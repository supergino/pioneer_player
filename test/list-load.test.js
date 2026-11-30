'use strict';

/**
 * Test di regressione del caricamento tracklist USB/NET (senza hardware).
 *
 * Il firmware all'avvio invia solo le righe NLS della pagina visibile (4 voci)
 * e un NLU con il totale (16). La lista NON deve essere considerata completa
 * finché le voci non hanno un titolo: prima bastava che l'array fosse lungo
 * quanto il totale (NLU riempiva di segnaposto) e il watchdog smetteva di
 * chiedere la lista completa, lasciando la tracklist ferma alle prime voci
 * finché non si premeva ↻.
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

const TRACKS = Array.from({ length: 16 }, (_, i) => 'Track ' + (i + 1));

function fullListXml() {
  const items = TRACKS.map((title, i) =>
    '<item id="' + i + '" title="' + title + '" iconid="2d" icontype="M" selectable="1"/>'
  ).join('');
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<response status="ok"><listinfo><list totalitems="' + TRACKS.length + '">' +
    items + '</list></listinfo></response>';
}

function createReceiver() {
  const sockets = [];
  // Payload per NLA: all'inizio il firmware è in riproduzione e rifiuta.
  const state = { nla: '<?xml version="1.0" encoding="utf-8"?>' +
    '<response status="fail"><error code="[3]"/>' +
    ' Warning: unsupported at this moment</response>' };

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

        if (code === 'SLI' && param === 'QSTN') {
          socket.write(packet('SLI', '2A'));
        } else if (code === 'NST' && param === 'QSTN') {
          socket.write(packet('NST', 'P--'));
        } else if (code === 'NLT' && param === 'QSTN') {
          socket.write(packet('NLT', 'F12200000000000102FF00'));
        } else if (code === 'NLA') {
          socket.write(packet('NLA', state.nla));
        } else if (code === 'NTC' && param === 'LIST') {
          // Il dispositivo torna in UI lista.
          socket.write(packet('NLT', 'F12200000000000010FF00'));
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
    // Simula la pagina NLS + NLU che il dispositivo manda all'avvio.
    pushPage() {
      for (const socket of sockets) {
        socket.write(packet('NLU', '00000010'));
        for (let i = 0; i < 4; i++) {
          socket.write(packet('NLS', 'U' + i + 'M' + TRACKS[i]));
        }
      }
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('la pagina NLS/NLU non marca la tracklist come completa', async (t) => {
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
  assert.strictEqual(client.state.input, '2A');

  receiver.pushPage();
  await sleep(600);
  const titles = (client.state.listItems || []).map((it) => it && it.title);
  assert.strictEqual(client.state.listTotal, 16);
  // Niente 16 segnaposto vuoti: solo le 4 voci realmente ricevute.
  assert.strictEqual(client.state.listItems.length, 4);
  assert.deepStrictEqual(titles, TRACKS.slice(0, 4));
  // E soprattutto: NON completa (il watchdog deve continuare a chiedere NLA).
  assert.strictEqual(client.state.listComplete, false);

  // NLA rifiutata: la lista già caricata non deve essere svuotata.
  client.send('NLA', 'L00000400000010');
  await sleep(400);
  assert.strictEqual(client.state.listItems.length, 4);
  assert.strictEqual(client.state.listComplete, false);

  // Il firmware torna in modalità lista e risponde con l'XML completo.
  receiver.state.nla = fullListXml();
  client.send('NLA', 'L00000400000010');
  await sleep(600);
  assert.strictEqual(client.state.listItems.length, 16);
  assert.strictEqual(client.state.listComplete, true);
  assert.deepStrictEqual(client.state.listItems.map((it) => it.title), TRACKS);
});
