'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const {
  EiscpClient,
  probeTcp,
  wakeOnLan,
  discoverEiscp,
  INPUTS,
  LISTENING_MODES,
  NETWORK_SERVICES,
  DEFAULT_PORT,
  hex2,
  tonePart,
} = require('./eiscp');

// --- Info build ------------------------------------------------------------
// Servono a capire se l'app in esecuzione è l'ultima versione: la versione
// arriva da package.json, la data di build dalla mtime più recente dei file
// serviti (che corrisponde alla copia effettuata durante la build Tauri).
const BUILD_INFO = (() => {
  let version = '0.0.0';
  try {
    version = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || version;
  } catch (_) { /* usa il valore di default */ }
  let buildTime = null;
  try {
    const files = [
      __filename,
      path.join(__dirname, 'eiscp.js'),
      path.join(__dirname, 'public', 'index.html'),
    ];
    const times = files.map((file) => {
      try { return fs.statSync(file).mtimeMs; } catch (_) { return 0; }
    });
    const latest = Math.max.apply(null, times);
    if (latest) buildTime = new Date(latest).toISOString();
  } catch (_) { /* build time non disponibile */ }
  return { version, buildTime, node: process.version };
})();

const HTTP_PORT = process.env.HTTP_PORT ? Number(process.env.HTTP_PORT) : 3000;
let deviceHost = process.env.DEVICE_HOST || '192.168.100.6';
let devicePort = process.env.DEVICE_PORT ? Number(process.env.DEVICE_PORT) : DEFAULT_PORT;

const client = new EiscpClient(deviceHost, devicePort);

// MAC del ricevitore per il Wake-on-LAN (usato per accendersi dallo standby
// quando la rete non risponde ancora ai comandi eISCP).
const DEVICE_MAC = process.env.DEVICE_MAC || '00:09:B0:1F:A9:DF';

// Broadcast della rete del dispositivo, derivato dall'IP (x.y.z.255).
function deviceBroadcast() {
  if (process.env.DEVICE_BROADCAST) return process.env.DEVICE_BROADCAST;
  const parts = String(deviceHost).split('.');
  if (parts.length === 4) return parts.slice(0, 3).join('.') + '.255';
  return '255.255.255.255';
}

// Invia il magic packet e forza un tentativo di connessione immediato.
async function wakeReceiver() {
  try {
    const result = await wakeOnLan(DEVICE_MAC, deviceBroadcast());
    client.logLine('out', 'WoL magic packet → ' + DEVICE_MAC);
    client.reconnectNow();
    return result;
  } catch (e) {
    client.logLine('out', 'WoL fallito: ' + e.message);
    throw e;
  }
}

// Accende il ricevitore e verifica che il comando abbia avuto effetto.
// Alcuni firmware in standby di rete accettano la connessione ma ignorano
// PWR 01: in quel caso si invia un magic packet Wake-on-LAN e si riprova.
function powerOnAndVerify() {
  const sent = client.send('PWR', '01');
  if (!sent) return false;
  setTimeout(() => { if (client.connected) client.send('PWR', 'QSTN'); }, 800);
  setTimeout(async () => {
    if (client.state.power === 'on') return;
    client.logLine('out', 'PWR 01 senza effetto: invio Wake-on-LAN e riprovo');
    try { await wakeOnLan(DEVICE_MAC, deviceBroadcast()); } catch (_) {}
    setTimeout(() => {
      if (client.connected) client.send('PWR', '01');
      setTimeout(() => { if (client.connected) client.send('PWR', 'QSTN'); }, 800);
    }, 4000);
  }, 3000);
  return true;
}

const app = express();app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Server-Sent Events: live state pushes
// ---------------------------------------------------------------------------

const sseClients = new Set();

function broadcast(event, data) {
  const payload = 'event: ' + event + '\n' + 'data: ' + JSON.stringify(data) + '\n\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}

client.on('status', (s) => broadcast('status', s));
client.on('state', (s) => broadcast('state', s));
client.on('log', (l) => broadcast('log', l));
  client.on('nla', (data) => broadcast('nla', data));

// ---------------------------------------------------------------------------
// Caricamento automatico della tracklist USB/NET
// ---------------------------------------------------------------------------
// Appena connesso il ricevitore invia spontaneamente solo le prime righe NLS
// della pagina corrente (tipicamente 4 voci) e NON la lista completa: quella
// si ottiene solo con NLA. Il caricamento non deve dipendere dal browser (che
// può aprirsi mentre il dispositivo è momentaneamente irraggiungibile),
// quindi lo orchestra il server, con retry finché la lista non è completa.
const LIST_INPUTS = ['2A', '2B', '2C'];
// Sorgenti con trasporto continuo (NET/USB/AirPlay): supportano ricerca
// avanti/indietro, repeat e shuffle.
const MEDIA_INPUTS = ['2B', '29', '2A', '2C', '2D'];
// Il lettore CD integrato supporta repeat e shuffle (ma non la ricerca).
const REPEAT_INPUTS = MEDIA_INPUTS.concat(['23']);
const LIST_RETRY_MS = 4000;
let listLoadTimer = null;
let listRequestPending = false;

function isListInput() {
  return LIST_INPUTS.includes(client.state.input);
}

function requestFullList(withListMode) {
  if (!client.connected) return false;
  if (listRequestPending) return false;
  listRequestPending = true;
  const ask = () => {
    if (!client.connected) {
      listRequestPending = false;
      return;
    }
    client.send('NLT', 'QSTN');
    client.send('NLA', buildNlaParam());
  };
  if (withListMode) {
    // Porta il dispositivo in modalità lista, poi chiede l'intera lista.
    // Il firmware impiega qualche centinaio di ms a uscire dall'UI
    // riproduzione: con 500 ms la prima richiesta NLA veniva rifiutata e
    // all'avvio restava solo la pagina NLS (4 voci).
    client.suppressNowPlaying(3000);
    client.send('NTC', 'LIST');
    setTimeout(ask, 900);
  } else {
    ask();
  }
  setTimeout(() => { listRequestPending = false; }, 2600);
  return true;
}

function scheduleFullList(delay, withListMode) {
  if (listLoadTimer) clearTimeout(listLoadTimer);
  listLoadTimer = setTimeout(() => requestFullList(withListMode), delay);
}

// Watchdog: finché la lista non è completa richiede NLA (senza NTC LIST, per
// non spostare il cursore del dispositivo durante la navigazione).
// Se però la lista è vuota o solo parziale e il firmware è in UI riproduzione
// (dove rifiuta le richieste XML), si torna prima in modalità lista come fa
// il pulsante ↻. I tentativi forzati sono limitati per non disturbare.
let listForceAttempts = 0;
const LIST_FORCE_MAX = 5;

const listWatchdog = setInterval(() => {
  if (!client.connected || !isListInput()) return;
  if (client.state.listComplete) {
    listForceAttempts = 0;
    return;
  }
  const items = client.state.listItems || [];
  const total = Number(client.state.listTotal) || 0;
  const loaded = items.filter((it) => it && String(it.title || '').trim()).length;
  const partial = !items.length || (total > 0 && loaded < total);
  if (client.state.listUiType === '2') {
    if (partial && listForceAttempts < LIST_FORCE_MAX) {
      listForceAttempts++;
      client.logLine('out', 'Lista incompleta (' + loaded + '/' + total +
        '): torno in modalità lista per ricaricarla');
      requestFullList(true);
    }
    return;
  }
  requestFullList(false);
}, LIST_RETRY_MS);
if (listWatchdog.unref) listWatchdog.unref();

let lastListInput = null;
client.on('state', (s) => {
  if (s.input !== lastListInput) {
    lastListInput = s.input;
    // Cambio sorgente: la nuova lista riparte dalla radice del servizio.
    client.state.listLayer = 1;
    client.state.listReqLayer = 1;
    listForceAttempts = 0;
    if (LIST_INPUTS.includes(s.input)) scheduleFullList(1000, true);
  }
});

// Ad ogni (ri)connessione il dispositivo riparte con le sole righe NLS:
// ricarica la lista completa se la sorgente attiva è USB/NET e la lista non
// è già completa (evita richieste inutili e il lampeggio delle icone).
client.on('status', (s) => {
  if (s.connected && isListInput() && !client.state.listComplete) {
    scheduleFullList(1200, true);
  }
});

// Info dispositivo: modello e area arrivano via UDP con ECNQSTN. La richiesta
// gira una volta per connessione, in background, senza bloccare l'avvio.
let deviceInfoRequested = false;
client.on('status', (s) => {
  if (!s.connected) {
    deviceInfoRequested = false;
    return;
  }
  if (deviceInfoRequested) return;
  deviceInfoRequested = true;
  discoverEiscp({ timeout: 800, targets: [deviceHost] })
    .then((devices) => {
      const info = devices.find((d) => d.host === deviceHost) || devices[0];
      if (!info) return;
      client.state.deviceModel = info.model || null;
      client.state.deviceArea = info.area || null;
      client.logLine('out', 'Device: ' + info.model + (info.area ? ' (' + info.area + ')' : ''));
      client.emit('state', client.state);
    })
    .catch(() => {});
});

app.get('/api/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  sseClients.add(res);
  res.write('event: status\ndata: ' + JSON.stringify(client.status()) + '\n\n');
  res.write('event: state\ndata: ' + JSON.stringify(client.state) + '\n\n');
  req.on('close', () => sseClients.delete(res));
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Catalogo delle sorgenti del Pioneer X-HM86D
// ---------------------------------------------------------------------------
// Raggruppa gli ingressi delle tre macro-categorie del dispositivo (locali,
// ingressi audio, rete/streaming) più il wireless. `server.js` lo invia al
// frontend in /api/state; i codici sono quelli eISCP (SLI). Se il dispositivo
// riporta una sorgente fuori catalogo, il frontend la mostra in "Altre".
const SOURCE_GROUPS = [
  {
    id: 'local',
    title: 'Sorgenti locali',
    hint: 'Lettori integrati',
    sources: [
      { code: '23', label: 'CD', action: 'input', desc: 'Lettore CD integrato: CD audio, CD-R/RW, MP3/WMA' },
      { code: '29', label: 'USB anteriore', action: 'input', desc: 'USB frontale: FAT16/FAT32, FLAC, WAV, ALAC, AIFF, DSD' },
      { code: '2A', label: 'USB posteriore', action: 'input', desc: 'USB posteriore: FAT16/FAT32, FLAC, WAV, ALAC, AIFF, DSD' },
      { code: '24', label: 'FM', action: 'input', desc: 'Radio FM analogica con RDS' },
      { code: '33', label: 'DAB/DAB+', action: 'input', desc: 'Radio digitale DAB/DAB+, senza fruscii' },
    ],
  },
  {
    id: 'wired',
    title: 'Ingressi audio',
    hint: 'Collegamenti via cavo',
    sources: [
      { code: '44', label: 'Ottico', action: 'input', desc: 'Ingresso ottico digitale: TV, console, lettore Blu-ray/DVD' },
      { code: '41', label: 'Linea', action: 'input', desc: 'Ingresso analogico RCA: cassette, giradischi, lettore MP3' },
    ],
    note: 'Questo modello non ha ingresso coassiale: usa l\'ottico per il segnale digitale.',
  },
  {
    id: 'network',
    title: 'Rete e streaming',
    hint: 'Connessione Internet',
    sources: [
      { code: '2B', label: 'NET', action: 'input', desc: 'Menu di rete: Spotify, TIDAL, Deezer, Amazon Music, AirPlay, Chromecast, FlareConnect, DTS Play-Fi, Music Server, TuneIn' },
    ],
    note: 'I servizi di rete (Spotify, TIDAL, Deezer, Amazon Music, TuneIn, AirPlay, Chromecast built-in, FlareConnect, DTS Play-Fi, Music Server) si selezionano dal menu NET del ricevitore o si avviano direttamente dall\'app: il Pioneer riproduce dalla rete.',
  },
  {
    id: 'wireless',
    title: 'Wireless e mobile',
    hint: 'Smartphone, tablet, computer',
    sources: [
      { code: '2E', label: 'Bluetooth', action: 'input', desc: 'Abbinamento universale con smartphone o PC' },
    ],
    note: 'AirPlay e Chromecast si avviano dal dispositivo Apple/Android: il Pioneer passa automaticamente in rete.',
  },
];

app.get('/api/state', (req, res) => {
  // Stato sempre fresco: senza no-store il browser può riusare una risposta
  // precedente (es. la pagina parziale inviata dal dispositivo all'avvio).
  res.set('Cache-Control', 'no-store');
  res.json({
    status: client.status(),
    state: client.state,
    inputs: INPUTS,
    sourceGroups: SOURCE_GROUPS,
    listeningModes: LISTENING_MODES,
    networkServices: NETWORK_SERVICES,
    build: BUILD_INFO,
  });
});

app.get('/api/log', (req, res) => {
  res.json(client.log.slice(-100));
});

// ---------------------------------------------------------------------------
// Album art
//
// Ordine di ricerca della copertina:
//   1. URL inviato dal dispositivo con NJA (copertina incorporata nel file).
//   2. Endpoint HTTP del ricevitore (/album_art.cgi), che su USB/NET restituisce
//      la copertina della traccia corrente, comprese folder.jpg / folder.png.
//   3. Ricerca online per artista + album/titolo (iTunes, Deezer, Cover Art
//      Archive): se il dispositivo non ha nessuna immagine si mostra una
//      copertina plausibile invece del segnaposto.
//
// Il server scarica l'immagine e la serve al browser (evita CORS, mixed-content
// e problemi di permessi LAN nel browser).
// ---------------------------------------------------------------------------

// Sorgenti per cui il ricevitore può esporre una copertina (USB/NET/streaming).
const DEVICE_ART_INPUTS = ['29', '2A', '2B', '2C', '2D', '2E'];
// La ricerca online si può disattivare con ONLINE_COVER=0.
const ONLINE_COVER = process.env.ONLINE_COVER !== '0';

let artCache = { key: null, buf: null, contentType: 'image/png' };
const artInflight = new Map();

// La copertina ha senso solo con un brano caricato/avviato. Durante la sola
// navigazione delle cartelle il ricevitore aggiorna comunque titolo/artista
// con la voce evidenziata: senza questo controllo comparirebbero copertine
// "casuali" (anche dalla ricerca online) pur non essendo in riproduzione.
function isPlaybackActive(st) {
  return st.playStatus === 'play' || st.playStatus === 'pause';
}

// Riconosce il formato dai magic bytes: alcuni dispositivi rispondono con
// content-type sbagliato (es. text/html) pur inviando un'immagine, altri
// restituiscono una pagina HTML di errore con status 200.
function imageKind(buf) {
  if (!buf || buf.length < 16) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (buf.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  return null;
}

async function fetchImage(url) {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(7000),
    headers: { 'User-Agent': 'PioneerHM86DController/2.0' },
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 500) throw new Error('immagine vuota');
  const kind = imageKind(buf);
  if (!kind) throw new Error('contenuto non immagine');
  return { buf, contentType: kind };
}

// --- Ricerca copertina online ----------------------------------------------

function normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function artistMatches(a, b) {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  if (!x || !y) return false;
  return y.includes(x) || x.includes(y);
}

// iTunes Search API: nessuna chiave, copertine 600x600 modificando la URL.
async function lookupItunesCover(artist, album, title) {
  const terms = [];
  if (artist && album) terms.push(artist + ' ' + album);
  if (album) terms.push(album);
  if (artist && title) terms.push(artist + ' ' + title);
  if (title) terms.push(title);

  for (const term of terms.slice(0, 2)) {
    try {
      const url = 'https://itunes.apple.com/search?media=music&entity=album&limit=8&term=' +
        encodeURIComponent(term);
      const r = await fetch(url, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'PioneerHM86DController/2.0' },
      });
      if (!r.ok) continue;
      const j = await r.json();
      const results = Array.isArray(j.results) ? j.results : [];
      if (!results.length) continue;
      // Preferisce un risultato dello stesso artista, altrimenti il primo.
      const pick = results.find((x) => artistMatches(artist, x.artistName)) || results[0];
      if (!pick || !pick.artworkUrl100) continue;
      const art = pick.artworkUrl100.replace(/\/\d+x\d+(bb|sr)?\.(jpg|jpeg|png)$/i, '/600x600bb.$2');
      return await fetchImage(art);
    } catch (_) { /* prova il termine successivo */ }
  }
  return null;
}

// Deezer: seconda fonte, buona copertura per album recenti.
async function lookupDeezerCover(artist, album) {
  const q = [artist, album].filter(Boolean).join(' ');
  if (!q) return null;
  try {
    const url = 'https://api.deezer.com/search/album?limit=5&q=' + encodeURIComponent(q);
    const r = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'PioneerHM86DController/2.0' },
    });
    if (!r.ok) return null;
    const j = await r.json();
    const results = Array.isArray(j.data) ? j.data : [];
    const pick = results.find((x) => artistMatches(artist, x.artist && x.artist.name)) || results[0];
    if (!pick) return null;
    const art = pick.cover_xl || pick.cover_big || pick.cover_medium;
    if (!art) return null;
    return await fetchImage(art);
  } catch (_) {
    return null;
  }
}

// Cover Art Archive (MusicBrainz): ultima risorsa, copre anche editoria
// indipendente e dischi non presenti negli store.
async function lookupCoverArtArchive(artist, album) {
  if (!artist || !album) return null;
  try {
    const query = 'release:"' + album + '" AND artist:"' + artist + '"';
    const url = 'https://musicbrainz.org/ws/2/release/?fmt=json&limit=3&query=' +
      encodeURIComponent(query);
    const r = await fetch(url, {
      signal: AbortSignal.timeout(7000),
      headers: { 'User-Agent': 'PioneerHM86DController/2.0 (https://github.com/)' },
    });
    if (!r.ok) return null;
    const j = await r.json();
    const releases = Array.isArray(j.releases) ? j.releases : [];
    for (const rel of releases) {
      if (!rel || !rel.id) continue;
      try {
        return await fetchImage('https://coverartarchive.org/release/' + rel.id + '/front-500');
      } catch (_) { /* release senza copertina: provo la successiva */ }
    }
  } catch (_) { /* rete non disponibile */ }
  return null;
}

// Cache (positiva e negativa) delle ricerche online: evita di ripetere le
// stesse chiamate ad ogni aggiornamento di stato della stessa traccia.
const coverLookupCache = new Map();
const COVER_CACHE_MS = 30 * 60 * 1000;
const COVER_CACHE_MAX = 80;

function lookupOnlineCover(artist, album, title) {
  if (!ONLINE_COVER) return Promise.resolve(null);
  const key = [artist, album, title].map(normalizeForMatch).join('|');
  if (!key.replace(/\|/g, '')) return Promise.resolve(null);

  const cached = coverLookupCache.get(key);
  if (cached && Date.now() - cached.at < COVER_CACHE_MS) return cached.promise;

  const entry = { at: Date.now(), promise: null };
  entry.promise = (async () => {
    // iTunes e Deezer in parallelo (risposte rapide); Cover Art Archive come
    // ultima risorsa. `attempt` trasforma "nessun risultato" in reject, così
    // Promise.any sceglie la prima fonte che trova davvero una copertina.
    const attempt = (p) => p.then((r) => {
      if (!r) throw new Error('nessuna copertina');
      return r;
    });
    const logFound = (result) => {
      client.logLine('out', 'Copertina online trovata per ' +
        [artist, album || title].filter(Boolean).join(' - '));
      return result;
    };
    try {
      return logFound(await Promise.any([
        attempt(lookupItunesCover(artist, album, title)),
        attempt(lookupDeezerCover(artist, album)),
      ]));
    } catch (_) { /* nessuna delle due ha trovato l'album */ }
    try {
      const result = await lookupCoverArtArchive(artist, album);
      if (result) return logFound(result);
    } catch (_) { /* rete non disponibile */ }
    return null;
  })();
  coverLookupCache.set(key, entry);
  if (coverLookupCache.size > COVER_CACHE_MAX) {
    coverLookupCache.delete(coverLookupCache.keys().next().value);
  }
  return entry.promise;
}

function sendArt(res, buf, contentType) {
  res.set('Content-Type', contentType);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(buf);
}

app.get('/api/art', async (req, res) => {
  const st = client.state;
  if (!isPlaybackActive(st)) {
    res.set('Cache-Control', 'no-store');
    return res.status(404).json({ error: 'nessuna riproduzione in corso' });
  }
  const version = String(req.query.v || '');

  // 1) URL NJA (solo http/https: i data: vengono usati direttamente dal browser).
  const njaUrl = typeof st.albumArtUrl === 'string' && /^https?:\/\//i.test(st.albumArtUrl)
    ? st.albumArtUrl
    : null;

  // 2) Endpoint HTTP del ricevitore. Nota: l'host è `client.host`, non
  // `state.host` (che non esiste: prima il fallback puntava a "undefined").
  const candidates = [];
  if (njaUrl) candidates.push(njaUrl);
  if (DEVICE_ART_INPUTS.includes(st.input)) {
    const hostPart = /^https?:\/\//i.test(client.host) ? client.host : 'http://' + client.host;
    candidates.push(hostPart + '/album_art.cgi?v=' + encodeURIComponent(version));
  }

  // La chiave include i metadati della traccia: gli URL del dispositivo
  // (es. /album_art.cgi) spesso non cambiano tra un brano e l'altro.
  const trackKey = [st.artist, st.album, st.title].join('|');
  const key = 'device:' + candidates.join('|') + '#' + version + '#' + trackKey;
  if (artCache.key === key && artCache.buf) return sendArt(res, artCache.buf, artCache.contentType);

  let pending = artInflight.get(key);
  if (!pending) {
    pending = (async () => {
      for (const url of candidates) {
        try {
          const img = await fetchImage(url);
          if (img) return img;
        } catch (_) { /* prova la sorgente successiva */ }
      }
      return null;
    })();
    artInflight.set(key, pending);
    pending.then(
      () => artInflight.delete(key),
      () => artInflight.delete(key)
    );
  }

  let deviceArt = null;
  try {
    deviceArt = await pending;
  } catch (_) { /* nessuna copertina dal dispositivo */ }

  if (deviceArt) {
    artCache = { key, buf: deviceArt.buf, contentType: deviceArt.contentType };
    return sendArt(res, deviceArt.buf, deviceArt.contentType);
  }

  // 3) Ricerca online per artista + album/titolo.
  const online = await lookupOnlineCover(st.artist, st.album, st.title);
  if (online) {
    artCache = { key, buf: online.buf, contentType: online.contentType };
    return sendArt(res, online.buf, online.contentType);
  }

  res.set('Cache-Control', 'no-store');
  return res.status(404).json({ error: 'album art non disponibile' });
});

// Il firmware non invia NJA spontaneamente ad ogni cambio traccia: la
// copertina va richiesta esplicitamente, altrimenti resta quella precedente
// (o il segnaposto). Il listener azzera l'art stantia e richiede NJA REQ.
let lastArtTrackKey = null;
let artRequestTimer = null;

function requestDeviceArt(delay = 700) {
  if (artRequestTimer) clearTimeout(artRequestTimer);
  artRequestTimer = setTimeout(() => {
    artRequestTimer = null;
    if (!client.connected) return;
    client.send('NJA', 'REQ');
    // Secondo tentativo: il firmware può rispondere prima di aver letto i tag
    // del nuovo brano (soprattutto in streaming).
    const retry = setTimeout(() => {
      if (client.connected) client.send('NJA', 'REQ');
    }, 2500);
    if (retry.unref) retry.unref();
  }, delay);
  if (artRequestTimer.unref) artRequestTimer.unref();
}

client.on('state', (s) => {
  if (!DEVICE_ART_INPUTS.includes(s.input) || !isPlaybackActive(s)) {
    // Fermo o in sola navigazione: butta via l'art precedente, così alla
    // prossima riproduzione non riappare una copertina vecchia/sbagliata.
    if (lastArtTrackKey !== null) {
      lastArtTrackKey = null;
      client.state.albumArtUrl = null;
      client.state.albumArtVersion = (client.state.albumArtVersion || 0) + 1;
      artCache = { key: null, buf: null, contentType: 'image/png' };
    }
    return;
  }
  const key = [s.input, s.title, s.artist, s.album, s.track].join('|');
  if (key === lastArtTrackKey) return;
  const hadTrack = lastArtTrackKey !== null;
  lastArtTrackKey = key;

  // Cambio traccia/sorgente: la copertina precedente non vale più.
  if (hadTrack && (s.title || s.artist || s.album || s.track)) {
    client.state.albumArtUrl = null;
    client.state.albumArtVersion = (client.state.albumArtVersion || 0) + 1;
    artCache = { key: null, buf: null, contentType: 'image/png' };
  }
  requestDeviceArt();
});

// ---------------------------------------------------------------------------
// Testi canzone: proxy per superare i blocchi CORS del browser.
// Prova più fonti pubbliche e restituisce solo la PRIMA versione trovata.
// ---------------------------------------------------------------------------
async function fetchLyricsFromOvh(artist, title) {
  const url = 'https://api.lyrics.ovh/v1/' +
    encodeURIComponent(artist) + '/' + encodeURIComponent(title);
  const r = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { 'User-Agent': 'PioneerHM86DController/2.0' }
  });
  if (!r.ok) return null;
  const j = await r.json();
  if (j.lyrics && j.lyrics.trim()) {
    return { text: j.lyrics, source: 'api.lyrics.ovh' };
  }
  return null;
}

async function fetchLyricsFromMakeItPersonal(artist, title) {
  const url = 'https://makeitpersonal.co/lyrics' +
    '?artist=' + encodeURIComponent(artist) +
    '&title=' + encodeURIComponent(title);
  const r = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { 'User-Agent': 'PioneerHM86DController/2.0' }
  });
  if (!r.ok) return null;
  const text = await r.text();
  if (text && text.trim() && !text.includes('No lyrics found')) {
    return { text: text.trim(), source: 'makeitpersonal.co' };
  }
  return null;
}

async function fetchLyricsFromSomeRandom(artist, title) {
  const url = 'https://some-random-api.ml/lyrics?' +
    'title=' + encodeURIComponent(artist + ' - ' + title);
  const r = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { 'User-Agent': 'PioneerHM86DController/2.0' }
  });
  if (!r.ok) return null;
  const j = await r.json();
  if (j.lyrics && j.lyrics.trim()) {
    return { text: j.lyrics, source: 'some-random-api.ml' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// MusicBrainz: informazioni CD (Disc ID o artista + album)
// ---------------------------------------------------------------------------

const MB_BASE = 'https://musicbrainz.org/ws/2';

async function mbFetch(path, query = {}) {
  const url = MB_BASE + path + '?' + new URLSearchParams(query);
  const r = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: {
      'User-Agent': 'PioneerHM86DController/2.0 ( https://github.com/andrea/pioneer )'
    }
  });
  if (!r.ok) throw new Error('MusicBrainz HTTP ' + r.status);
  return r.json();
}

async function cdLookupByDiscId(discid) {
  return mbFetch('/discid/' + encodeURIComponent(discid), { inc: 'recordings+artist-credits', fmt: 'json' });
}

// Dettaglio di una release: la ricerca (/release/?query=...) restituisce
// "media" senza l'elenco delle tracce, che va richiesto con inc=recordings
// sul lookup della release specifica. Serve anche inc=artist-credits per
// avere il nome dell'artista.
async function cdReleaseById(id) {
  return mbFetch('/release/' + encodeURIComponent(id), { inc: 'recordings+artist-credits', fmt: 'json' });
}

async function cdSearchByArtistAlbum(artist, album) {
  const parts = [];
  if (artist) parts.push('artist:"' + artist + '"');
  if (album) parts.push('release:"' + album + '"');
  const q = parts.join(' AND ');
  // Costruisce l'URL a mano: spazi -> +, niente altro encoding per evitare
  // che MusicBrainz riceva %3A al posto di : o %22 al posto di "
  const encodedQ = q.replace(/\s+/g, '+').replace(/"/g, '%22');
  const url = MB_BASE + '/release/?query=' + encodedQ + '&fmt=json&limit=10';
  const r = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: {
      'User-Agent': 'PioneerHM86DController/2.0 ( https://github.com/andrea/pioneer )'
    }
  });
  if (!r.ok) throw new Error('MusicBrainz HTTP ' + r.status);
  return r.json();
}

app.get('/api/cd/lookup', async (req, res) => {
  const { discid } = req.query || {};
  if (!discid) {
    return res.status(400).json({ error: 'discid richiesto' });
  }
  try {
    const data = await cdLookupByDiscId(discid);
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'MusicBrainz lookup fallito: ' + e.message });
  }
});

app.get('/api/cd/search', async (req, res) => {
  const { artist, album } = req.query || {};
  if (!artist && !album) {
    return res.status(400).json({ error: 'artista o album richiesti' });
  }

  // Costruisce una query MusicBrainz flessibile: artista e/o album,
  // entrambi opzionali, ricerca parziale (non esatta).
  try {
    const data = await cdSearchByArtistAlbum(artist, album);
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'MusicBrainz search fallito: ' + e.message });
  }
});

// Dettaglio release con elenco tracce (necessario dopo la ricerca).
app.get('/api/cd/release', async (req, res) => {
  const { id } = req.query || {};
  if (!id) {
    return res.status(400).json({ error: 'id release richiesto' });
  }
  try {
    const data = await cdReleaseById(id);
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'MusicBrainz release fallito: ' + e.message });
  }
});

// Allinea il contatore delle tracce CD con quello mostrato dal ricevitore.
// Necessario quando la skip viene data dal telecomando del dispositivo:
// l'HM86D non comunica il numero di traccia del CD via eISCP.
app.post('/api/cd/track', (req, res) => {
  const { delta, value } = req.body || {};
  if (value !== undefined && value !== null && value !== '') {
    client.cdSetTrack(value);
  } else {
    const d = parseInt(delta, 10) || 0;
    if (d !== 0) client.cdSkip(d);
    else client.cdEnsureTrack();
  }
  res.json({ ok: true, cdTrack: client.state.cdTrack });
});

// Tracklist CD con durate (da MusicBrainz): permette al controller di
// calcolare l'avanzamento automatico del contatore tracce, dato che il
// ricevitore non comunica né numero di traccia né tempo del CD.
app.post('/api/cd/tracklist', (req, res) => {
  const tracks = (req.body && req.body.tracks) || [];
  if (!Array.isArray(tracks)) {
    return res.status(400).json({ error: 'tracks deve essere un array' });
  }
  const list = client.setCdTracklist(tracks);
  res.json({ ok: true, tracks: list.length });
});

function cleanArtist(artist) {
  return String(artist || '')
    .replace(/\s*\(.*?fe[ae]t.*?\)/gi, '')
    .replace(/\s*[Ff]eat\..*/gi, '')
    .replace(/\s*[Ff]t\..*/gi, '')
    .replace(/\s*\(.*?con.*?\)/gi, '')
    .replace(/\s*\(.*?and.*?\)/gi, '')
    .replace(/\s*\(.*?vs\..*?\)/gi, '')
    .trim();
}

function cleanTitle(title) {
  return String(title || '')
    .replace(/\s*\(.*?\)/g, '')
    .replace(/\s*\[.*?\]/g, '')
    .replace(/\s*-.*[Rr]emix.*/gi, '')
    .replace(/\s*-.*[Ll]ive.*/gi, '')
    .replace(/\s*-.*[Vv]ersion.*/gi, '')
    .replace(/\s*-.*[Rr]adio.*/gi, '')
    .replace(/\s*-.*[Ee]dit.*/gi, '')
    .replace(/\s*-.*[Mm]ix.*/gi, '')
    .trim();
}

function lyricVariants(artist, title) {
  const a = cleanArtist(artist) || artist;
  const t = cleanTitle(title) || title;
  const variants = [];
  if (a !== artist || t !== title) variants.push({ artist: a, title: t });
  if (a !== artist) variants.push({ artist: a, title });
  if (t !== title) variants.push({ artist, title: t });
  // evita duplicati
  const seen = new Set();
  return variants.filter((v) => {
    const key = v.artist + '||' + v.title;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

app.get('/api/lyrics', async (req, res) => {
  const artist = req.query.artist || '';
  const title = req.query.title || '';
  if (!artist || !title) {
    return res.status(400).json({ error: 'artist e title richiesti' });
  }

  const variants = [{ artist, title }, ...lyricVariants(artist, title)];
  const sources = [
    (a, t) => fetchLyricsFromOvh(a, t),
    (a, t) => fetchLyricsFromMakeItPersonal(a, t),
    (a, t) => fetchLyricsFromSomeRandom(a, t),
  ];

  for (const v of variants) {
    for (const makeSource of sources) {
      try {
        const r = await makeSource(v.artist, v.title);
        if (r) {
          return res.json(r);
        }
      } catch (_) {
        // prova la fonte successiva
      }
    }
  }
  res.status(404).json({ error: 'Testo non trovato', artist, title });
});

app.post('/api/host', async (req, res) => {
  const { host, port } = req.body || {};
  if (!host) return res.status(400).json({ error: 'host required' });
  deviceHost = host;
  devicePort = port ? Number(port) : DEFAULT_PORT;
  deviceInfoRequested = false;
  client.setHost(deviceHost, devicePort);
  res.json({ ok: true, host: deviceHost, port: devicePort });
});

// Discovery UDP: cerca i ricevitori sulla rete locale (comando ECNQSTN).
// Non cambia da sola l'host attivo: il frontend mostra i dispositivi trovati
// e l'utente sceglie quale usare (POST /api/host).
app.get('/api/discover', async (req, res) => {
  const timeout = Math.min(5000, Math.max(300, Number(req.query.timeout) || 1800));
  const targets = ['255.255.255.255'];
  const broadcast = deviceBroadcast();
  if (broadcast && !targets.includes(broadcast)) targets.push(broadcast);
  if (deviceHost && !targets.includes(deviceHost)) targets.push(deviceHost);
  try {
    const devices = await discoverEiscp({ timeout, targets });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, devices, currentHost: deviceHost, currentPort: devicePort });
  } catch (e) {
    res.status(500).json({ error: 'Discovery failed', detail: e.message });
  }
});

app.get('/api/diag', async (req, res) => {
  const parts = String(deviceHost).split('.');
  const gatewayHost = parts.length === 4 ? parts.slice(0, 3).join('.') + '.1' : null;

  const tcp = await probeTcp(deviceHost, devicePort, 4000);
  const http = await probeTcp(deviceHost, 8080, 2000).catch(() => ({ ok: false }));
  const airplay = await probeTcp(deviceHost, 5000, 2000).catch(() => ({ ok: false }));
  const gateway = gatewayHost
    ? await probeTcp(gatewayHost, 80, 2500).catch(() => ({ ok: false }))
    : null;

  // Un processo avviato da launchd ha PPID 1: e' il modo corretto di eseguire
  // il server su macOS, perche' non eredita i limiti "Rete locale" dell'editor.
  const underLaunchd = process.ppid === 1;

  let analysis;
  if (tcp.ok) {
    analysis = {
      level: 'ok',
      message: 'Dispositivo raggiungibile: i comandi eISCP funzionano.' +
        (underLaunchd ? ' Server avviato correttamente tramite launchd.' : ''),
    };
  } else if (gateway && gateway.ok && !underLaunchd) {
    analysis = {
      level: 'permission',
      message:
        'Il gateway (' + gatewayHost + ') risponde ma il dispositivo no. Su macOS 15/26/27 ' +
        'l\'accesso alla "Rete locale" e\' bloccato per le app che ospitano il terminale ' +
        '(Cursor, VS Code, ecc.). Avvia il server con ./launch.sh (usa launchd) oppure ' +
        'concedi il permesso in Impostazioni di Sistema > Privacy e sicurezza > Rete locale.',
    };
  } else if (gateway && gateway.ok) {
    analysis = {
      level: 'unreachable',
      message:
        'Il gateway (' + gatewayHost + ') è raggiungibile ma il dispositivo no: ' +
        'controlla che il ricevitore sia acceso e che l\'IP ' + deviceHost + ' sia corretto.',
    };
  } else {
    analysis = {
      level: 'offline',
      message:
        'Né il dispositivo né il gateway rispondono: rete assente, Wi-Fi diversa o IP errato.',
    };
  }

  res.json({
    host: deviceHost,
    port: devicePort,
    gateway: gatewayHost,
    tcp60128: tcp,
    http8080: http,
    airplay5000: airplay,
    gatewayTest: gateway,
    serverContext: {
      pid: process.pid,
      ppid: process.ppid,
      underLaunchd,
    },
    analysis,
    clientStatus: client.status(),
    lastError: client.lastError,
  });
});

app.post('/api/wol', async (req, res) => {
  const mac = (req.body && req.body.mac) || '00:09:B0:1F:A9:DF';
  const broadcast = (req.body && req.body.broadcast) || null;
  try {
    const result = await wakeOnLan(mac, broadcast);
    res.json({ ok: true, mac, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message, results: e.results });
  }
});

// Costruisce il parametro NLA che chiede l'intera lista (0 → totale),
// invece di un numero fisso di tracce. Segue lo stesso schema del progetto
// mkulesh/onpc (XmlListInfoMsg.getListedData): il layer è quello della lista
// corrente ed è tenuto dal client (`state.listLayer`), mai un valore fisso.
function currentListLayer() {
  const itemLayer = (client.state.listItems || [])
    .map((it) => Number(it && it.layers))
    .find((n) => Number.isFinite(n) && n > 0);
  const layer = Number(client.state.listLayer) || itemLayer || 1;
  return Math.max(1, Math.min(255, layer));
}

function buildNlaParam() {
  const layers = currentListLayer();
  client.state.listReqLayer = layers;
  const total = Math.max(
    Number(client.state.listNumberOfItems) || 0,
    Number(client.state.listTotal) || 0
  ) || 0xFFFF;
  const end = total.toString(16).toUpperCase().padStart(4, '0');
  const layerHex = layers.toString(16).toUpperCase().padStart(2, '0');
  return 'L0000' + layerHex + '0000' + end;
}

app.post('/api/list/refresh', (req, res) => {
  if (!client.connected) {
    return res.status(503).json({ error: 'Device not reachable' });
  }
  // Reset any previous snapshot so we build the USB list from scratch.
  client.state.listItems = [];
  client.state.listTotal = 0;
  client.state.listComplete = false;
  client.state.listNumberOfItems = 0;
  // NTC LIST per entrare in modalità lista + NLA per l'intera lista.
  // NLS non va inviato: restituisce solo le prime righe della pagina e può
  // sovrascrivere/azzerare la lista completa (vedi AGENTS §7).
  listRequestPending = false;
  listForceAttempts = 0;
  // La lista sta per essere ricaricata: mentre il dispositivo la rilegge
  // invia i metadati della voce evidenziata, che non sono il brano in ascolto.
  client.suppressNowPlaying(4000);
  requestFullList(true);
  res.json({ ok: true });
});

app.get('/api/list/snapshot', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    items: client.state.listItems || [],
    total: client.state.listTotal || 0,
    complete: client.state.listComplete === undefined ? false : client.state.listComplete,
    title: client.state.title || '',
    layers: client.state.listLayer || 0,
  });
});

app.post('/api/list/select', (req, res) => {
  const { id, folder } = req.body || {};
  if (!client.connected) {
    return res.status(503).json({ error: 'Device not reachable' });
  }
  const itemId = parseInt(id, 10) || 0;
  const item = (client.state.listItems || []).find((it) => Number(it && it.id) === itemId);
  // Il layer deve essere quello della lista attualmente visualizzata: il
  // ricevitore lo allega a ogni item dell'XML. Usare un valore sbagliato
  // (o un fallback fisso) fa rispondere "unsupported at this moment".
  const layers = Math.max(1, Math.min(255,
    Number(item && item.layers) || currentListLayer()));
  const param = 'I' + hex2(layers) +
    itemId.toString(16).toUpperCase().padStart(4, '0') + '----';
  const isFolder = folder === true || folder === 1 || folder === '1' ||
    !!(item && (item.iconid === '29' || item.iconid === 'HS01' || item.icontype === 'F'));

  // La lista sta per cambiare solo se si entra in una cartella: selezionando
  // un brano la lista visualizzata resta valida (niente "Caricamento…").
  client.state.listComplete = !isFolder;
  // Entrando in una cartella il dispositivo aggiorna titolo/artista con la
  // prima voce della nuova lista: non deve sovrascrivere il brano in ascolto.
  if (isFolder) client.suppressNowPlaying(4000);

  const doSelect = () => {
    if (!client.connected) return;
    client.send('NLA', param);
    if (isFolder) client.state.listLayer = Math.min(255, layers + 1);
    setTimeout(() => { if (client.connected) client.send('NLT', 'QSTN'); }, 700);
    // Dopo la selezione il firmware manda i metadati a scatti: prima il
    // titolo (ma artista/albumo vuoti), poi i valori corretti. Si richiedono
    // esplicitamente poco dopo per avere subito artista/albumo del brano.
    if (!isFolder) {
      setTimeout(() => client.refreshNowPlaying(true), 1200);
      setTimeout(() => client.refreshNowPlaying(true), 3000);
    }
    // In riproduzione il firmware risponde "unsupported" alle richieste XML:
    // l'XML completo si richiede solo per le cartelle e se la UI è in lista.
    setTimeout(() => {
      if (!client.connected || !isFolder) return;
      if (client.state.listUiType !== '2') requestFullList(false);
    }, 1400);
  };

  // Dopo il play il ricevitore passa in modalità riproduzione (NLT u=2) e
  // rifiuta la selezione finché non lo si riporta in modalità lista.
  if (client.state.listUiType === '2') {
    client.send('NTC', 'LIST');
    setTimeout(doSelect, 500);
  } else {
    doSelect();
  }

  res.json({ ok: true, param, layers, playbackMode: client.state.listUiType === '2' });
});

// In modalità riproduzione i comandi di navigazione lista (NTC UP/DOWN/RETURN)
// non vengono accettati: prima si riporta il dispositivo in modalità lista.
function withListMode(fn) {
  if (!client.connected) return;
  // Navigazione lista: il dispositivo descrive con NTI/NAT/NAL la voce
  // evidenziata, non il brano in riproduzione.
  client.suppressNowPlaying(4000);
  if (client.state.listUiType === '2') {
    client.send('NTC', 'LIST');
    setTimeout(fn, 500);
  } else {
    fn();
  }
}

function refreshListAfterNav(delay) {
  setTimeout(() => {
    if (!client.connected) return;
    client.send('NLT', 'QSTN');
    if (client.state.listUiType !== '2') {
      client.send('NLA', buildNlaParam());
    }
  }, delay);
}

app.post('/api/list/back', (req, res) => {
  if (!client.connected) {
    return res.status(503).json({ error: 'Device not reachable' });
  }
  client.state.listComplete = false;
  client.state.listLayer = Math.max(1, currentListLayer() - 1);
  withListMode(() => {
    client.send('NTC', 'RETURN');
    refreshListAfterNav(600);
  });
  res.json({ ok: true });
});

app.post('/api/list/up', (req, res) => {
  if (!client.connected) {
    return res.status(503).json({ error: 'Device not reachable' });
  }
  client.state.listComplete = false;
  withListMode(() => {
    client.send('NTC', 'UP');
    refreshListAfterNav(500);
  });
  res.json({ ok: true });
});

app.post('/api/list/down', (req, res) => {
  if (!client.connected) {
    return res.status(503).json({ error: 'Device not reachable' });
  }
  client.state.listComplete = false;
  withListMode(() => {
    client.send('NTC', 'DOWN');
    refreshListAfterNav(500);
  });
  res.json({ ok: true });
});

app.post('/api/command', async (req, res) => {
  const { action, value, player } = req.body || {};

  if (!client.connected) {
    // Accensione da standby: il ricevitore non risponde a eISCP finché non è
    // sveglio, quindi si invia prima un magic packet Wake-on-LAN e si forza
    // subito un nuovo tentativo di connessione.
    const turningOn = action === 'power' && value !== 'off';
    if (turningOn) {
      try {
        const wol = await wakeReceiver();
        return res.json({ ok: true, waking: true, mac: DEVICE_MAC, wol });
      } catch (e) {
        return res.status(502).json({
          error: 'Wake-on-LAN failed',
          detail: e.message,
          hint: 'Il ricevitore non risponde e il magic packet non è partito. ' +
            'Verifica che sia alimentato e collegato alla rete.',
        });
      }
    }
    return res.status(503).json({
      error: 'Device not reachable',
      detail: client.lastError || 'not connected',
      hint: 'Check that the receiver is powered on and reachable at ' +
        deviceHost + ':' + devicePort + '. Use the diagnostics panel.',
    });
  }

  let ok = false;

  switch (action) {
    case 'power':
      if (value === 'off') ok = client.send('PWR', '00');
      else if (value === 'on') ok = powerOnAndVerify();
      else if (client.state.power === 'on') ok = client.send('PWR', '00');
      else ok = powerOnAndVerify();
      break;
    case 'volume':
      ok = client.send('MVL', hex2(Math.max(0, Math.min(100, Number(value)))));
      break;
    case 'volumeUp':
      ok = client.send('MVL', 'UP');
      break;
    case 'volumeDown':
      ok = client.send('MVL', 'DOWN');
      break;
    case 'mute':
      if (value === true || value === 'on') ok = client.send('AMT', '01');
      else if (value === false || value === 'off') ok = client.send('AMT', '00');
      else ok = client.send('AMT', 'TG');
      break;
    case 'input':
      ok = client.send('SLI', String(value));
      break;
    case 'play':
    case 'pause':
    case 'stop':
    case 'next':
    case 'prev': {
      const isCd = player === 'cd' || client.state.input === '23';
      if (isCd) {
        // Lettore CD integrato: comandi CCD. Le skip sono SKIP.F / SKIP.R
        // (non TRUP/TRDN, che valgono solo per il trasporto NET/USB).
        const mapCd = { play: 'PLAY', pause: 'PAUSE', stop: 'STOP', next: 'SKIP.F', prev: 'SKIP.R' };
        ok = client.send('CCD', mapCd[action]);
        if (ok) {
          if (action === 'play') {
            client.cdEnsureTrack();
            client.emit('state', client.state);
          } else if (action === 'next') {
            client.cdSkip(1);
          } else if (action === 'prev') {
            client.cdSkip(-1);
          }
          // Richiede subito lo stato del lettore: l'orologio virtuale deve
          // fermarsi (pausa/stop) o ripartire (play) senza attendere il
          // polling periodico.
          setTimeout(() => client.send('CST', 'QSTN'), 200);
        }
      } else {
        const mapNet = { play: 'PLAY', pause: 'PAUSE', stop: 'STOP', next: 'TRUP', prev: 'TRDN' };
        ok = client.send('NTC', mapNet[action]);
        // Dopo una skip il firmware manda i metadati a scatti: si richiedono
        // esplicitamente per avere artista/albumo del brano nuovo.
        if (ok && (action === 'next' || action === 'prev' || action === 'play')) {
          setTimeout(() => client.refreshNowPlaying(true), 1200);
          setTimeout(() => client.refreshNowPlaying(true), 3000);
        }
      }
      break;
    }
    case 'bass':
      ok = client.send('TFR', tonePart('B', Math.max(-10, Math.min(10, Number(value)))));
      if (ok) setTimeout(() => client.send('TFR', 'QSTN'), 250);
      break;
    case 'treble':
      ok = client.send('TFR', tonePart('T', Math.max(-10, Math.min(10, Number(value)))));
      if (ok) setTimeout(() => client.send('TFR', 'QSTN'), 250);
      break;
    case 'digitalFilter': {
      // Filtro digitale del DAC interno (DGF): 00 Slow, 01 Sharp, 02 Short.
      const v = String(value || '').toUpperCase();
      if (!['00', '01', '02'].includes(v)) {
        return res.status(400).json({ error: 'digitalFilter non valido (00/01/02)' });
      }
      ok = client.send('DGF', v);
      if (ok) setTimeout(() => client.send('DGF', 'QSTN'), 250);
      break;
    }
    case 'listeningMode': {
      // Modalità di ascolto (LMD), es. 00 Stereo, 01 Direct.
      const v = String(value || '').toUpperCase();
      if (!/^[0-9A-F]{2}$/.test(v)) {
        return res.status(400).json({ error: 'listeningMode non valido (codice esadecimale a 2 cifre)' });
      }
      ok = client.setListeningMode(v);
      if (ok) setTimeout(() => client.send('LMD', 'QSTN'), 300);
      break;
    }
    case 'musicOptimizer': {
      // Music Optimizer (MOT): on / off / toggle.
      if (value === 'on' || value === 'off') {
        ok = client.send('MOT', value === 'on' ? '01' : '00');
        if (ok) client.state.musicOptimizer = value;
      } else {
        ok = client.toggleMusicOptimizer();
      }
      if (ok) {
        client.emit('state', client.state);
        setTimeout(() => client.send('MOT', 'QSTN'), 300);
      }
      break;
    }
    case 'phaseMatchingBass': {
      // Phase Matching Bass (PMB): on / off / toggle.
      if (value === 'on' || value === 'off') {
        ok = client.send('PMB', value === 'on' ? '01' : '00');
        if (ok) client.state.phaseMatchingBass = value;
      } else {
        ok = client.togglePhaseMatchingBass();
      }
      if (ok) {
        client.emit('state', client.state);
        setTimeout(() => client.send('PMB', 'QSTN'), 300);
      }
      break;
    }
    case 'pBass': {
      // P.BASS / Bass Enhancer (PBS): on / off / toggle.
      const v = String(value === undefined ? 'toggle' : value).toLowerCase();
      if (!['on', 'off', 'toggle'].includes(v)) {
        return res.status(400).json({ error: 'pBass non valido (on/off)' });
      }
      const next = v === 'toggle'
        ? (client.state.pBass === 'on' ? 'off' : 'on')
        : v;
      ok = client.send('PBS', next === 'on' ? '01' : '00');
      if (ok) {
        client.state.pBass = next;
        client.emit('state', client.state);
        setTimeout(() => client.send('PBS', 'QSTN'), 300);
      }
      break;
    }
    case 'tuner': {
      // Sintonizzatore: up / down (ricerca), band (cambio banda), direct.
      const v = String(value || 'up').toLowerCase();
      const map = { up: 'UP', down: 'DOWN', band: 'BAND', direct: 'DIRECT' };
      if (!map[v]) return res.status(400).json({ error: 'tuner: valore non valido (up/down/band/direct)' });
      ok = client.send('TUN', map[v]);
      if (ok) {
        setTimeout(() => {
          client.send('TUN', 'QSTN');
          client.send('PRS', 'QSTN');
        }, 600);
      }
      break;
    }
    case 'tunerPreset': {
      // Preset radio: up / down oppure numero assoluto 1..40.
      const raw = String(value === undefined ? 'up' : value).toLowerCase();
      let param = null;
      if (raw === 'up') param = 'UP';
      else if (raw === 'down') param = 'DOWN';
      else if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        if (n < 1 || n > 40) return res.status(400).json({ error: 'tunerPreset: numero fuori range (1..40)' });
        param = hex2(n);
      }
      if (!param) return res.status(400).json({ error: 'tunerPreset: valore non valido' });
      ok = client.send('PRS', param);
      if (ok) setTimeout(() => client.send('PRS', 'QSTN'), 500);
      break;
    }
    case 'rds': {
      // RDS Information (RDS): 00 RT, 01 PTY, 02 TP, oppure UP per ciclare.
      const v = String(value === undefined ? 'up' : value).toUpperCase();
      if (!['00', '01', '02', 'UP'].includes(v)) {
        return res.status(400).json({ error: 'rds: valore non valido (00/01/02/up)' });
      }
      ok = client.send('RDS', v);
      break;
    }
    case 'seek': {
      // Ricerca avanti/indietro per NET/USB (NTC FF/REW). Il lettore CD
      // integrato non espone FF/REW tra i comandi CCD e le altre sorgenti
      // (tuner, ingressi analogici) non hanno un trasporto continuo.
      if (!MEDIA_INPUTS.includes(client.state.input)) {
        return res.status(400).json({ error: 'La ricerca è disponibile solo per le sorgenti NET/USB' });
      }
      const v = String(value || 'forward').toLowerCase();
      const param = v === 'backward' || v === 'rew' ? 'REW' : 'FF';
      ok = client.send('NTC', param);
      break;
    }
    case 'repeat':
      if (!REPEAT_INPUTS.includes(client.state.input)) {
        return res.status(400).json({ error: 'Repeat non disponibile per questa sorgente' });
      }
      ok = client.toggleRepeat();
      break;
    case 'shuffle':
      if (!REPEAT_INPUTS.includes(client.state.input)) {
        return res.status(400).json({ error: 'Shuffle non disponibile per questa sorgente' });
      }
      ok = client.toggleShuffle();
      break;
    case 'firmware':
      ok = client.send('FWV', 'QSTN');
      break;
    case 'sleep': {
      if (value === 'off' || value === 0) ok = client.send('SLP', 'OFF');
      else ok = client.send('SLP', Number(value).toString(16).toUpperCase().padStart(2, '0'));
      break;
    }
    case 'dimmer':
      ok = client.send('DIM', String(value));
      break;
    case 'raw':
      if (req.body.code) ok = client.send(String(req.body.code), String(req.body.param || ''));
      break;
    default:
      return res.status(400).json({ error: 'Unknown action: ' + action });
  }

  if (!ok) return res.status(500).json({ error: 'Failed to send command' });
  res.json({ ok: true, action, state: client.state });
});

app.listen(HTTP_PORT, process.env.HTTP_BIND || '0.0.0.0', () => {
  console.log('==============================================');
  console.log('  Pioneer HM86D Controller (eISCP)');
  console.log('==============================================');
  console.log('  Web UI   : http://localhost:' + HTTP_PORT);
  console.log('  Device   : ' + deviceHost + ':' + devicePort + ' (eISCP)');
  console.log('  Protocol : eISCP over TCP (Onkyo/Pioneer/Integra)');
  console.log('==============================================');
  client.connect();
});
