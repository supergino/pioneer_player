'use strict';

/**
 * Test di regressione del Now Playing (senza hardware).
 *
 * Verifica che:
 *  - un cambio traccia durante la riproduzione aggiorni titolo/artista/album
 *    anche se il dispositivo non manda NST=stop (avanzamento automatico USB);
 *  - la navigazione della lista non sovrascriva i metadati del brano in ascolto.
 *
 *   node --test test/
 */

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');

const { EiscpClient } = require('../eiscp.js');

function packet(code, parameter) {
  const body = Buffer.from('!1' + code + parameter + '\x1a', 'utf8');
  const header = Buffer.alloc(16, 0);
  header.write('ISCP', 0, 'ascii');
  header.writeUInt32BE(16, 4);
  header.writeUInt32BE(body.length, 8);
  header.writeUInt8(1, 12);
  return Buffer.concat([header, body]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Ricevitore finto minimale: risponde alle query e permette di inviare i
// metadati di un nuovo brano come farebbe il firmware reale.
function createReceiver() {
  const sockets = [];
  const answers = {
    PWRQSTN: '01', MVLQSTN: '30', AMTQSTN: '00', SLIQSTN: '2A',
    LMDQSTN: '00', MOTQSTN: '01', PMBQSTN: '00', PBSQSTN: '01',
    TFRQSTN: 'B+0T+0', DGFQSTN: '01', NFIQSTN: 'FLAC/192000/24',
    NSTQSTN: 'P', NTRQSTN: '0001/0010', NSVQSTN: '0A',
  };
  const state = { tag: '1' };

  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const idx = buffer.indexOf('ISCP');
        if (idx < 0 || buffer.length < idx + 16) break;
        const headerSize = buffer.readUInt32BE(idx + 4);
        const dataSize = buffer.readUInt32BE(idx + 8);
        if (buffer.length < idx + headerSize + dataSize) break;
        const body = buffer.slice(idx + headerSize, idx + headerSize + dataSize)
          .toString('utf8').split('\x1a')[0];
        buffer = buffer.slice(idx + headerSize + dataSize);
        const code = body.substr(2, 3);
        const param = body.slice(5);

        if (code === 'NST' && param === 'QSTN') {
          socket.write(packet('NST', 'P'));
        } else if (code === 'NTI' && param === 'QSTN') {
          socket.write(packet('NTI', 'Track ' + state.tag));
        } else if (code === 'NAT' && param === 'QSTN') {
          socket.write(packet('NAT', 'Artist ' + state.tag));
        } else if (code === 'NAL' && param === 'QSTN') {
          socket.write(packet('NAL', 'Album ' + state.tag));
        } else if (answers[code + param]) {
          socket.write(packet(code, answers[code + param]));
        }
      }
    });
  });

  return {
    state,
    listen() {
      return new Promise((resolve) => server.listen(0, '127.0.0.1',
        () => resolve(server.address().port)));
    },
    // Metadati inviati spontaneamente dal firmware al cambio brano.
    pushMetadata(tag) {
      state.tag = tag;
      for (const socket of sockets) {
        socket.write(packet('NTI', 'Track ' + tag));
        socket.write(packet('NAT', 'Artist ' + tag));
        socket.write(packet('NAL', 'Album ' + tag));
      }
    },
    // Metadati "crudi" (per simulare risposte vuote o nomi di file).
    pushRaw(values) {
      for (const socket of sockets) {
        for (const code of ['NTI', 'NAT', 'NAL']) {
          if (values[code] === undefined) continue;
          socket.write(packet(code, values[code]));
        }
      }
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('il cambio traccia aggiorna il Now Playing e la navigazione non lo sovrascrive',
  async (t) => {
    const receiver = createReceiver();
    const port = await receiver.listen();
    const client = new EiscpClient('127.0.0.1', port);
    client.reconnectDelay = 500;
    client.connect();
    t.after(async () => {
      client.disconnect();
      await receiver.close();
    });

    await sleep(1200);
    receiver.pushMetadata('1');
    await sleep(600);
    assert.strictEqual(client.state.title, 'Track 1');
    assert.strictEqual(client.state.artist, 'Artist 1');

    // Avanzamento automatico: il firmware manda solo i metadati.
    receiver.pushMetadata('2');
    await sleep(600);
    assert.strictEqual(client.state.title, 'Track 2');
    assert.strictEqual(client.state.artist, 'Artist 2');
    assert.strictEqual(client.state.album, 'Album 2');

    // Navigazione lista: i metadati della voce evidenziata vanno ignorati.
    client.suppressNowPlaying(1500);
    receiver.pushMetadata('voce-evidenziata');
    await sleep(400);
    assert.strictEqual(client.state.title, 'Track 2');

    // Finestra scaduta: il cambio traccia torna ad aggiornare.
    await sleep(1300);
    receiver.pushMetadata('3');
    await sleep(600);
    assert.strictEqual(client.state.title, 'Track 3');
  });

test('i metadati vuoti o "nome file" non cancellano il Now Playing', async (t) => {
  const receiver = createReceiver();
  const port = await receiver.listen();
  const client = new EiscpClient('127.0.0.1', port);
  client.reconnectDelay = 500;
  client.connect();
  t.after(async () => {
    client.disconnect();
    await receiver.close();
  });

  await sleep(1200);
  receiver.pushMetadata('1');
  await sleep(600);
  assert.strictEqual(client.state.title, 'Track 1');
  assert.strictEqual(client.state.artist, 'Artist 1');
  assert.strictEqual(client.state.album, 'Album 1');

  // Selezionando una traccia il firmware manda prima artista/albumo vuoti:
  // non devono azzerare i valori buoni (senza questo i testi non trovavano
  // più nulla, perché la chiave diventava " - titolo").
  receiver.pushRaw({ NAT: '', NAL: '', NTI: '' });
  await sleep(500);
  assert.strictEqual(client.state.title, 'Track 1');
  assert.strictEqual(client.state.artist, 'Artist 1');
  assert.strictEqual(client.state.album, 'Album 1');

  // In modalità lista il device manda il nome del file: non è il titolo.
  receiver.pushRaw({ NTI: '01. Track 1.flac' });
  await sleep(400);
  assert.strictEqual(client.state.title, 'Track 1');

  // Se il titolo non è ancora noto, si usa quello della voce corrispondente
  // della lista (NTR) invece del nome file.
  client.state.title = null;
  client.state.track = 1;
  client.state.listItems = [{ id: 0, title: 'Track 1' }];
  receiver.pushRaw({ NTI: '01. Track 1.flac' });
  await sleep(400);
  assert.strictEqual(client.state.title, 'Track 1');

  // Senza lista e senza track: il nome file NON viene accettato (aspettiamo
  // NTI corretto dal polling o dalla lista). Il titolo resta quello precedente
  // o null.
  client.state.title = 'Old Title';
  client.state.track = null;
  client.state.listItems = [];
  receiver.pushRaw({ NTI: 'down_the-myth.flac' });
  await sleep(400);
  assert.strictEqual(client.state.title, 'Old Title');

  // Con track noto ma senza lista: il nome file viene ripulito.
  client.state.title = null;
  client.state.track = 1;
  client.state.listItems = [];
  receiver.pushRaw({ NTI: 'down_the-myth.flac' });
  await sleep(400);
  assert.strictEqual(client.state.title, 'Down The Myth');

  // 'N/A' vale come valore vuoto.
  receiver.pushRaw({ NAT: 'N/A' });
  await sleep(400);
  assert.strictEqual(client.state.artist, 'Artist 1');
});
