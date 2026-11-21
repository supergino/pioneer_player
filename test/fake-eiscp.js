'use strict';

/**
 * Ricevitore eISCP finto, per sviluppare e testare l'app senza hardware.
 *
 *   node test/fake-eiscp.js            # ascolta su 127.0.0.1:60129
 *   FAKE_INPUT=2B node test/fake-eiscp.js   # simula la sorgente NET
 *   FAKE_CST=P-R node test/fake-eiscp.js    # stato CD (play + repeat)
 *
 * Poi, in un altro terminale:
 *
 *   DEVICE_HOST=127.0.0.1 DEVICE_PORT=60129 HTTP_PORT=3100 node server.js
 *   open http://127.0.0.1:3100
 *
 * Risponde ai comandi di stato (PWR/MVL/AMT/SLI/LMD/MOT/PMB/FWV/TUN/PRS/
 * NST/NTI/NAT/TFR/DGF/CST/DST...) e logga ogni pacchetto ricevuto.
 */

const net = require('net');

const PORT = Number(process.env.FAKE_PORT) || 60129;
const HOST = process.env.FAKE_HOST || '127.0.0.1';
const INPUT = process.env.FAKE_INPUT || '24';   // 24 = FM, 2B = NET, 23 = CD
const CD_STATUS = process.env.FAKE_CST || 'P-S'; // play + shuffle

const RESPONSES = {
  'PWRQSTN': '01',
  'MVLQSTN': '30',
  'AMTQSTN': '00',
  'SLIQSTN': INPUT,
  'LMDQSTN': '00',
  'MOTQSTN': '01',
  'PMBQSTN': '00',
  'PBSQSTN': '01',
  'FWVQSTN': 'v0.0.0-fake',
  'TUNQSTN': 'F10000',
  'PRSQSTN': '05',
  'NSTQSTN': 'P',
  'NTIQSTN': 'Radio Nova',
  'NATQSTN': 'Radio Nova',
  'TFRQSTN': 'B+4T+2',
  'DGFQSTN': '01',
  'NSVQSTN': '0A',
  'CSTQSTN': CD_STATUS,
  'DSTQSTN': '04',
};

function buildPacket(code, parameter) {
  const body = Buffer.from('!1' + code + parameter + '\x1A', 'utf8');
  const header = Buffer.alloc(16, 0);
  header.write('ISCP', 0, 'ascii');
  header.writeUInt32BE(16, 4);
  header.writeUInt32BE(body.length, 8);
  header.writeUInt8(1, 12);
  return Buffer.concat([header, body]);
}

const server = net.createServer((socket) => {
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const idx = buffer.indexOf('ISCP');
      if (idx < 0 || buffer.length < idx + 16) break;
      const headerSize = buffer.readUInt32BE(idx + 4);
      const dataSize = buffer.readUInt32BE(idx + 8);
      const end = idx + headerSize + dataSize;
      if (buffer.length < end) break;
      const body = buffer.slice(idx + headerSize, end).toString('utf8').split('\x1A')[0];
      buffer = buffer.slice(end);
      const code = body.substr(2, 3);
      const param = body.slice(5);
      console.log('RX', code, param);

      const answer = RESPONSES[code + param];
      if (answer) socket.write(buildPacket(code, answer));
      // I comandi di stato del tuner rispondono anche dopo UP/DOWN.
      if (code === 'TUN' && (param === 'UP' || param === 'DOWN')) {
        socket.write(buildPacket('TUN', 'F10000'));
      }
      if (code === 'PRS' && (param === 'UP' || param === 'DOWN')) {
        socket.write(buildPacket('PRS', '05'));
      }
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log('fake eISCP receiver on ' + HOST + ':' + PORT + ' (input ' + INPUT + ')');
});
