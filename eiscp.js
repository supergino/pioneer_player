'use strict';

/**
 * Minimal eISCP (Extended Integrated Services Control Protocol) client
 * for Onkyo / Pioneer / Integra network receivers.
 *
 * Protocol reference: https://github.com/mkulesh/onpc
 *
 * Wire format (TCP port 60128):
 *   "ISCP"            4 bytes magic
 *   headerSize        4 bytes big-endian (always 16)
 *   dataSize          4 bytes big-endian
 *   version           4 bytes (1)
 *   0,0,0             3 reserved bytes
 *   body              "!" + category(1) + code(3) + parameter + 0x1A
 *
 * Example: power query
 *   !1PWRQSTN\x1A
 */

const net = require('net');
const dgram = require('dgram');
const EventEmitter = require('events');

const DEFAULT_PORT = 60128;
const CATEGORY = '1';

// Una lista USB/NET è completa solo se il dispositivo ha dichiarato il totale
// e ogni voce ha davvero un titolo. Attenzione: NLS carica solo la pagina
// visibile (4 voci) e NLU allunga l'array con segnaposto vuoti, quindi la sola
// lunghezza dell'array NON basta a considerare la lista completa.
function isListComplete(items, total) {
  if (!Array.isArray(items) || !items.length) return false;
  if (!(Number(total) > 0) || items.length < Number(total)) return false;
  return items.every((it) => !!(it && String(it.title || '').trim()));
}

// Estensioni dei file audio: quando il dispositivo è in modalità lista,
// NTI/NAT/NAL descrivono la voce evidenziata e il titolo arriva come nome
// del file ("01. Brano.flac") invece che come titolo del brano.
const AUDIO_FILE_RE = /\.(flac|mp3|wav|aiff?|m4a|m4b|alac|dsf|wma|ogg|oga|aac|ape|opus|mp4|m4v|mpc)$/i;

// Normalizza un metadato eISCP: '' e 'N/A' sono "nessun valore".
function normalizeMeta(value) {
  const v = String(value === undefined || value === null ? '' : value).trim();
  if (!v || /^N\/?A$/i.test(v)) return null;
  return v;
}

// Da un nome file ricava un titolo leggibile ("01. brano_artist.flac" →
// "01. Brano artist"), usato come ultima risorsa quando il dispositivo
// comunica solo il nome del file.
function titleFromFilename(value) {
  const base = String(value || '').replace(AUDIO_FILE_RE, '');
  const words = base.replace(/[-_+]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return null;
  return words.replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Packet building / parsing
// ---------------------------------------------------------------------------

function buildPacket(code, parameter = '', category = CATEGORY) {
  const body = Buffer.from('!' + category + code + parameter + '\x1A', 'utf8');
  const header = Buffer.alloc(16, 0);
  header.write('ISCP', 0, 'ascii');
  header.writeUInt32BE(16, 4);          // header size
  header.writeUInt32BE(body.length, 8); // data size
  header.writeUInt8(1, 12);             // version
  return Buffer.concat([header, body]);
}

/**
 * Try to extract one complete eISCP message from a buffer.
 * Returns { code, parameter, raw, consumed } or null if incomplete.
 */
function extractMessage(buf) {
  const idx = buf.indexOf('ISCP');
  if (idx < 0) return null;
  if (buf.length < idx + 16) return null;

  const headerSize = buf.readUInt32BE(idx + 4);
  const dataSize = buf.readUInt32BE(idx + 8);
  if (headerSize < 16 || dataSize <= 0) {
    // corrupted: drop one byte and resync
    return { resync: true, consumed: idx + 1 };
  }
  const end = idx + headerSize + dataSize;
  if (buf.length < end) return null;

  const body = buf.slice(idx + headerSize, end).toString('utf8');
  const clean = body.split(/[\x1A\r\n]/)[0];
  if (!clean.startsWith('!') || clean.length < 5) {
    return { resync: true, consumed: end };
  }
  const category = clean[1];
  const code = clean.substr(2, 3);
  const parameter = clean.slice(5);
  return { code, category, parameter, raw: clean, consumed: end };
}

// ---------------------------------------------------------------------------
// Command helpers
// ---------------------------------------------------------------------------

function hex2(n) {
  return n.toString(16).toUpperCase().padStart(2, '0');
}

function tonePart(marker, value) {
  if (value === 0) return marker + '00';
  const sign = value < 0 ? '-' : '+';
  return marker + sign + Math.abs(value).toString(16).toUpperCase();
}

const INPUTS = {
  '00': 'VIDEO1', '01': 'VIDEO2', '02': 'VIDEO3', '03': 'VIDEO4',
  '04': 'VIDEO5', '05': 'VIDEO6', '06': 'VIDEO7', '07': 'EXTRA1',
  '08': 'EXTRA2', '10': 'BD/DVD', '11': 'STRM BOX', '12': 'TV',
  '20': 'TAPE1', '21': 'TAPE2', '22': 'PHONO', '23': 'CD',
  '24': 'FM', '25': 'AM', '26': 'TUNER', '27': 'MUSIC SERVER',
  '28': 'INTERNET RADIO', '29': 'USB (front)', '2A': 'USB (rear)',
  '2B': 'NET', '2C': 'USB', '2D': 'AIRPLAY', '2E': 'BLUETOOTH',
  '2F': 'USB DAC', '30': 'MULTI CH', '31': 'XM', '32': 'SIRIUS',
  '33': 'DAB', '40': 'UNIVERSAL', '41': 'LINE', '42': 'LINE2',
  '44': 'OPTICAL', '45': 'COAXIAL', '55': 'HDMI5', '56': 'HDMI6',
  '57': 'HDMI7', '80': 'SOURCE',
};

const PLAY_STATES = {
  S: 'stop', P: 'play', p: 'pause', F: 'fast-forward',
  R: 'rewind', E: 'end',
};

// Modalità di ascolto eISCP (comando LMD). Il catalogo completo è enorme:
// qui ci sono le voci sensate per un impianto stereo come l'X-HM86D. Se il
// dispositivo riporta un codice fuori elenco, l'app lo mostra comunque.
const LISTENING_MODES = {
  '00': 'Stereo',
  '01': 'Direct',
  '02': 'Surround',
  '0F': 'Mono',
  '11': 'Pure Audio',
  '80': 'Auto Surround',
};

// Servizi di rete eISCP (NSV) usati dal ricevitore.
const NETWORK_SERVICES = {
  '00': 'Music Server',
  '01': 'Preferiti',
  '02': 'vTuner',
  '03': 'SiriusXM',
  '04': 'Pandora',
  '05': 'Rhapsody',
  '06': 'Last.fm',
  '07': 'Napster',
  '08': 'Slacker',
  '09': 'Mediafly',
  '0A': 'Spotify',
  '0B': 'AUPEO!',
  '0C': 'Radiko',
  '0D': 'e-onkyo music',
  '0E': 'TuneIn Radio',
  '0F': 'mp3tunes',
  '10': 'Simfy',
  '11': 'Home Media',
  '12': 'Deezer',
  '13': 'iHeartRadio',
  '18': 'AirPlay',
  '19': 'TIDAL',
  '1A': 'onkyo music',
  'F0': 'USB (front)',
  'F1': 'USB (rear)',
};

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

class EiscpClient extends EventEmitter {
  constructor(host, port = DEFAULT_PORT) {
    super();
    this.host = host;
    this.port = port;
    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.lastError = null;
    this.buffer = Buffer.alloc(0);
    this.reconnectDelay = 2000;
    this.reconnectTimer = null;
    this.shouldReconnect = true;
    this.lastMessageAt = 0;
    this.connectedAt = 0;
    this.pollTimer = null;
    this.state = {
      power: null,            // 'on' | 'standby'
      volume: null,           // 0..100
      volumeMax: null,
      mute: null,             // boolean
      input: null,            // code e.g. '23'
      inputName: null,
      listeningMode: null,
      musicOptimizer: null,       // Music Optimizer (MOT): 'on' | 'off'
      phaseMatchingBass: null,    // Phase Matching Bass (PMB): 'on' | 'off'
      pBass: null,                // P.BASS / Bass Enhancer (PBS): 'on' | 'off'
      firmware: null,             // versione firmware (FWV)
      playStatus: null,           // 'stop' | 'play' | 'pause' | null
      title: null,
      artist: null,
      album: null,
      track: null,          // traccia corrente (NET/USB), numero
      trackTotal: null,     // tracce totali (NET/USB)
      listInfo: null,
      time: null,
      // --- Lettore CD integrato (sorgente 23) ---
      cdStatus: null,       // stop / play / pause / fast-forward / rewind (CST)
      cdRepeat: null,       // '-' spentto, 'R' tutto, '1' traccia singola (CST)
      cdShuffle: null,      // '-' spentto, 'S' casuale (CST)
      cdDisc: null,         // 'none' / 'audio' / 'mp3' (DST)
      cdTrack: null,        // numero della traccia CD in ascolto
      cdTrackKnown: false,  // true se cdTrack è valorizzato
      cdTracklist: [],      // durate (ms) delle tracce CD, indice 0 = traccia 1
      cdAvgDuration: 0,     // durata media (ms) delle tracce con durata nota
      cdElapsed: 0,         // secondi trascorsi nella traccia CD corrente
      cdTime: null,         // "elapsed/total" del CD (CTM), se il dispositivo lo invia
      albumArtUrl: null,
      albumArtVersion: 0,
      albumArtAt: 0,
      bass: null,
      treble: null,
      digitalFilter: null,   // filtro DAC: '00' slow, '01' sharp, '02' short (DGF)
      sleep: null,
      dimmer: null,
      networkService: null,
      raw: {},                // last parameter per code
      listItems: [],          // USB / NET track list snapshot
      listTotal: 0,           // total number of tracks reported by device
      listComplete: false,    // true when we have the full list
      listNumberOfItems: 0,   // totale tracce dichiarato dal dispositivo (NLT)
      listCursor: 0,           // cursore nella lista NET (NLT)
      listLayer: 1,            // layer corrente della lista (1 = radice del servizio)
      listLayers: 1,           // ultimo valore di layer dichiarato da NLT
      listUiType: null,        // '0' lista, '2' riproduzione (NLT)
      listReqLayer: 1,         // layer usato nell'ultima richiesta XML (NLA)
      fileFormat: null,       // formato file (MP3, FLAC, DSD, WAV, …)
      sampleFrequency: null,  // frequenza di campionamento (Hz)
      bitRate: null,          // bitrate / bit profondità
      // --- Sintonizzatore FM / DAB ---
      tunerBand: null,          // 'FM' | 'AM' | 'DAB' (se deducibile)
      tunerFrequency: null,     // MHz per FM, kHz per AM
      tunerFrequencyText: null, // stringa pronta per la UI
      tunerPreset: null,        // numero preset (1..40)
      tunerRds: null,           // ultimo valore del comando RDS (solo display)
      // --- Ripetizione / casuale per NET/USB (NTC non ha query) ---
      netRepeat: false,         // stato ottimistico (il dispositivo non lo riporta)
      netShuffle: false,
      // --- Info dispositivo ---
      deviceModel: null,        // modello (risposta ECN)
      deviceArea: null,         // area (risposta ECN)
      // Comandi che il dispositivo ha dimostrato di supportare: il frontend
      // usa questa mappa per mostrare solo i pannelli realmente disponibili.
      supported: {},
    };
    this.log = [];
    // Finestra in cui i metadati (NTI/NAT/NAL/NLT) vanno ignorati perché il
    // ricevitore descrive la voce evidenziata nella lista e non il brano in
    // riproduzione. Si attiva solo mentre si naviga la lista (vedi
    // suppressNowPlaying), non durante la normale riproduzione: altrimenti un
    // cambio traccia automatico non aggiornerebbe mai titolo/artista.
    this.npBlockUntil = 0;
  }

  // Blocca per `ms` l'aggiornamento di titolo/artista/album. Da chiamare
  // quando si inviano comandi di navigazione lista (NTC UP/DOWN/RETURN,
  // ricarica lista o ingresso in cartella).
  suppressNowPlaying(ms = 4000) {
    this.npBlockUntil = Date.now() + ms;
    return this.npBlockUntil;
  }

  // True se i metadati in arrivo descrivono la voce evidenziata della lista
  // invece del brano in riproduzione e vanno quindi scartati.
  metadataSuppressed() {
    return Date.now() < (this.npBlockUntil || 0);
  }

  // Titolo della voce attualmente in riproduzione, se la lista caricata
  // contiene la traccia corrente (NTR) con un titolo leggibile.
  listTitleForCurrentTrack() {
    const n = Number(this.state.track);
    if (!n) return null;
    const item = (this.state.listItems || [])[n - 1];
    return item && String(item.title || '').trim() ? item.title : null;
  }

  // Richiede i metadati del brano in riproduzione. Il ricevitore NON li manda
  // spontaneamente al cambio traccia automatico, quindi vanno richiesti
  // periodicamente. L'unico caso in cui NON vanno richiesti è quando l'utente
  // sta navigando la lista (metadataSuppressed=true), perché lì NTI/NAT/NAL
  // descrivono la voce evidenziata e non il brano in ascolto.
  refreshNowPlaying(force = false) {
    if (!this.connected) return false;
    if (this.metadataSuppressed()) return false;
    // Se non siamo in play/pausa, non ha senso chiedere i metadati del brano.
    if (this.state.playStatus !== 'play' && this.state.playStatus !== 'pause') return false;
    this.send('NTI', 'QSTN');
    this.send('NAT', 'QSTN');
    this.send('NAL', 'QSTN');
    return true;
  }

  setHost(host, port = DEFAULT_PORT) {
    this.host = host;
    this.port = port;
    // Le capacità sono legate al dispositivo: cambiando host si riparte da zero.
    this.state.supported = {};
    this.state.deviceModel = null;
    this.state.deviceArea = null;
    this.disconnect();
    this.connect();
  }

  logLine(dir, text) {
    const entry = { t: Date.now(), dir, text };
    this.log.push(entry);
    if (this.log.length > 200) this.log.shift();
    this.emit('log', entry);
  }

  connect() {
    if (this.connecting || this.connected) return;
    this.connecting = true;
    this.lastError = null;

    const socket = new net.Socket();
    this.socket = socket;

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      this.connecting = false;
      this.connected = false;
      this.lastError = err && err.code ? err.code : (err && err.message) || 'error';
      this.emit('status', this.status());
      try { socket.destroy(); } catch (_) {}
      this.scheduleReconnect();
    };

    socket.setTimeout(5000);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      this.connecting = false;
      this.connected = true;
      this.lastError = null;
      this.connectedAt = Date.now();
      this.lastMessageAt = Date.now();
      socket.setTimeout(0);
      // Keepalive TCP: rileva più in fretta socket morte dopo lo standby.
      try { socket.setKeepAlive(true, 15000); } catch (_) {}
      this.buffer = Buffer.alloc(0);
      this.logLine('out', 'TCP connected to ' + this.host + ':' + this.port);
      this.emit('status', this.status());
      this.queryAll();
      this.startPolling();
    });

    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('timeout', () => fail(new Error('timeout')));
    socket.on('error', (err) => {
      if (!this.connected) {
        fail(err);
      } else {
        this.lastError = err.code || err.message;
        this.emit('status', this.status());
      }
    });
    socket.on('close', () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.connecting = false;
      this.stopPolling();
      if (wasConnected) this.logLine('out', 'TCP disconnected');
      this.emit('status', this.status());
      if (this.shouldReconnect) this.scheduleReconnect();
    });

    socket.connect(this.port, this.host);
  }

  // Forza un tentativo di connessione immediato, annullando l'attesa del
  // prossimo reconnect schedulato (usato dopo il Wake-on-LAN).
  reconnectNow() {
    this.shouldReconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.connected && !this.connecting) this.connect();
  }

  scheduleReconnect() {
    if (!this.shouldReconnect || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  disconnect() {
    this.shouldReconnect = false;
    this.stopPolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try { this.socket.destroy(); } catch (_) {}
      this.socket = null;
    }
    this.connected = false;
    this.connecting = false;
  }

  startPolling() {
    this.stopPolling();
    // Refresh key values periodically (every 10s)
    this.pollTimer = setInterval(() => {
      if (!this.connected) return;
      this.send('PWR', 'QSTN');
      this.send('MVL', 'QSTN');
      this.send('AMT', 'QSTN');
      this.send('SLI', 'QSTN');
      this.send('TFR', 'QSTN');
      this.send('DGF', 'QSTN');
      this.send('NFI', 'QSTN');
      this.send('LMD', 'QSTN');
      this.send('MOT', 'QSTN');
      this.send('PMB', 'QSTN');
      this.send('PBS', 'QSTN');
      if (this.state.input === '23') {
        // Sorgente CD: il lettore integrato risponde solo ai comandi CD
        // (CST = stato, DST = disco). NST/NTR restano muti.
        this.send('CST', 'QSTN');
        this.send('DST', 'QSTN');
      } else {
        this.send('NST', 'QSTN');
        this.send('NTR', 'QSTN');
        // Sincronizzazione periodica dei metadati del brano in ascolto: se il
        // firmware non invia NTI/NAT al cambio traccia (o li invia tardi) il
        // titolo si riallinea comunque. refreshNowPlaying() non fa nulla
        // mentre la lista è aperta, perché lì NTI/NAT descrivono la voce
        // evidenziata e non il brano in riproduzione.
        this.refreshNowPlaying();
      }
      if (this.state.input === '24' || this.state.input === '33') {
        // FM / DAB: frequenza e preset possono cambiare dal telecomando.
        this.send('TUN', 'QSTN');
        this.send('PRS', 'QSTN');
        this.send('NTI', 'QSTN');
        this.send('NAT', 'QSTN');
      }
    }, 10000);
    if (this.pollTimer.unref) this.pollTimer.unref();

    // Orologio virtuale del CD: il dispositivo non comunica il numero di
    // traccia (NTR/CTM muti in sorgente CD), quindi l'avanzamento viene
    // calcolato con lo stato play/pause (CST) e le durate delle tracce
    // inviate dal browser (MusicBrainz).
    this.cdClockTimer = setInterval(() => this.tickCdClock(), 1000);
    if (this.cdClockTimer.unref) this.cdClockTimer.unref();

    // Polling ravvicinato dello stato del lettore CD: serve a cogliere subito
    // play/pausa/stop (anche dati dal telecomando), così l'orologio virtuale
    // si ferma entro pochi secondi invece che al polling generale da 10 s.
    this.cdPollTimer = setInterval(() => {
      if (!this.connected || this.state.input !== '23') return;
      this.send('CST', 'QSTN');
    }, 2000);
    if (this.cdPollTimer.unref) this.cdPollTimer.unref();

    // Watchdog della connessione: se il ricevitore va in standby profondo la
    // socket TCP può restare "aperta" senza FIN (half-open). In quel caso il
    // client crederebbe di essere connesso e i comandi andrebbero persi.
    // Se non arriva alcun messaggio per 25 s, la connessione viene chiusa e
    // riavviata (il polling invia query ogni 10 s, quindi il silenzio è anomalo).
    this.watchdogTimer = setInterval(() => this.checkStaleConnection(), 5000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
  }

  // True se la socket è connessa ma il dispositivo non risponde più.
  checkStaleConnection() {
    if (!this.connected) return;
    const last = this.lastMessageAt || this.connectedAt || 0;
    if (!last) return;
    const silentMs = Date.now() - last;
    if (silentMs < 25000) return;
    this.logLine('out', 'Nessuna risposta da ' + Math.round(silentMs / 1000) +
      's: riconnessione');
    try { this.socket.destroy(); } catch (_) {}
  }

  // Avanza il contatore delle tracce CD in base al tempo effettivamente
  // trascorso in riproduzione e alla durata delle tracce note.
  tickCdClock() {
    const st = this.state;
    if (st.input !== '23' || !st.cdTracklist || !st.cdTracklist.length) return;
    if (st.cdStatus !== 'play') {
      // In pausa/stop l'orologio è fermo: azzeriamo il riferimento temporale
      // così il tempo di pausa non viene conteggiato.
      this.cdLastTick = null;
      return;
    }

    const now = Date.now();
    const last = this.cdLastTick || now;
    this.cdLastTick = now;
    let delta = (now - last) / 1000;
    if (!isFinite(delta) || delta <= 0) return;
    // ignora salti enormi (sospensione, cambio host): massimo 5 minuti
    if (delta > 300) delta = 300;

    // Tempo trascorso (ms) dall'inizio della traccia corrente.
    let remaining = (st.cdElapsed || 0) * 1000 + delta * 1000;
    let advanced = false;

    // Durata della traccia corrente: se MusicBrainz non la pubblica si usa
    // la media delle durate note come stima.
    const durationOf = (track) => {
      const known = st.cdTracklist[track - 1] || 0;
      return known || st.cdAvgDuration || 0;
    };

    let duration = durationOf(st.cdTrack || 1);
    // Consuma il tempo trascorso: può attraversare più traguardi (recupero
    // dopo un blocco del server o del sistema).
    let guard = 0;
    while (duration > 0 && remaining >= duration && guard < 100) {
      guard++;
      if (st.cdTrack >= st.cdTracklist.length) {
        // Ultima traccia della tracklist: il contatore non può avanzare,
        // il tempo resta fermo al valore della durata.
        remaining = duration;
        break;
      }
      remaining -= duration;
      st.cdTrack = st.cdTrack + 1;
      advanced = true;
      duration = durationOf(st.cdTrack);
    }

    st.cdElapsed = Math.max(0, remaining) / 1000;
    if (advanced) {
      this.emit('state', st);
      this.logLine('out', 'CD: traccia ' + st.cdTrack + ' (avanzamento automatico)');
    }
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.cdClockTimer) {
      clearInterval(this.cdClockTimer);
      this.cdClockTimer = null;
    }
    if (this.cdPollTimer) {
      clearInterval(this.cdPollTimer);
      this.cdPollTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  queryAll() {
    const queries = [
      ['PWR', 'QSTN'], ['MVL', 'QSTN'], ['AMT', 'QSTN'],
      ['SLI', 'QSTN'], ['LMD', 'QSTN'], ['NST', 'QSTN'],
      ['TFR', 'QSTN'], ['DGF', 'QSTN'], ['SLP', 'QSTN'], ['DIM', 'QSTN'],
      ['MOT', 'QSTN'], ['PMB', 'QSTN'], ['PBS', 'QSTN'], ['FWV', 'QSTN'],
      ['NTI', 'QSTN'], ['NAT', 'QSTN'], ['NAL', 'QSTN'],
      ['NTR', 'QSTN'], ['NTM', 'QSTN'], ['NSV', 'QSTN'],
      ['CST', 'QSTN'], ['DST', 'QSTN'], ['CTM', 'QSTN'],
      ['NFI', 'QSTN'], ['NJA', 'REQ'],
    ];
    if (this.state.input === '24' || this.state.input === '33') {
      queries.push(['TUN', 'QSTN'], ['PRS', 'QSTN']);
    }
    for (const [code, par] of queries) this.send(code, par);
  }

  send(code, parameter = '') {
    if (!this.connected || !this.socket) {
      this.logLine('out', '(offline) ' + code + parameter);
      return false;
    }
    const packet = buildPacket(code, parameter);
    this.socket.write(packet);
    this.logLine('>>', code + (parameter ? ' ' + parameter : ''));
    return true;
  }

  onData(chunk) {
    this.lastMessageAt = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // Guard against runaway buffer
    if (this.buffer.length > 1024 * 1024) {
      this.buffer = this.buffer.slice(-4096);
    }

    for (;;) {
      const msg = extractMessage(this.buffer);
      if (!msg) break;
      if (msg.resync) {
        this.buffer = this.buffer.slice(msg.consumed);
        continue;
      }
      this.buffer = this.buffer.slice(msg.consumed);
      this.handleMessage(msg);
    }
  }

  handleMessage(msg) {
    const { code, parameter } = msg;
    this.state.raw[code] = parameter;
    // Capacità: ogni risposta ricevuta dimostra che il comando è supportato.
    // Il frontend usa `state.supported` per nascondere i controlli inutili.
    // Alcuni firmware rispondono "NAK" ai comandi non supportati: in quel
    // caso il comando viene segnato come non disponibile.
    const rejected = /^(NAK|ERROR)$/i.test(String(parameter || '').trim());
    this.state.supported[code] = !rejected;
    this.logLine('<<', code + ' ' + parameter);

    switch (code) {
      case 'PWR':
        if (parameter === '00') this.state.power = 'standby';
        else if (parameter === '01') this.state.power = 'on';
        break;
      case 'MVL': {
        const v = parseInt(parameter, 16);
        if (!isNaN(v)) this.state.volume = v;
        break;
      }
      case 'AMT':
        if (parameter === '00') this.state.mute = false;
        else if (parameter === '01') this.state.mute = true;
        break;
      case 'SLI':
        if (parameter && parameter !== 'N/A') {
          const previous = this.state.input;
          this.state.input = parameter;
          this.state.inputName = INPUTS[parameter] || parameter;
          if (previous !== parameter) {
            // Lo stato repeat/shuffle del NET/USB non è interrogabile:
            // cambiando sorgente si riparte da una stima neutra.
            this.state.netRepeat = false;
            this.state.netShuffle = false;
          }
        }
        if (parameter === '23') {
          // Selezionata la sorgente CD: interroga subito il lettore integrato.
          setTimeout(() => {
            if (!this.connected) return;
            this.send('CST', 'QSTN');
            this.send('DST', 'QSTN');
          }, 300);
        } else if (parameter === '24' || parameter === '33') {
          // Sorgente FM o DAB: frequenza e preset del sintonizzatore.
          setTimeout(() => {
            if (!this.connected) return;
            this.send('TUN', 'QSTN');
            this.send('PRS', 'QSTN');
            this.send('NTI', 'QSTN');
            this.send('NAT', 'QSTN');
          }, 300);
        }
        break;
      case 'LMD':
        this.state.listeningMode = String(parameter || '').trim().toUpperCase() || null;
        break;
      case 'MOT':
        // Music Optimizer: 00 off, 01 on.
        if (parameter === '00') this.state.musicOptimizer = 'off';
        else if (parameter === '01') this.state.musicOptimizer = 'on';
        break;
      case 'PMB':
        // Phase Matching Bass: 00 off, 01 on.
        if (parameter === '00') this.state.phaseMatchingBass = 'off';
        else if (parameter === '01') this.state.phaseMatchingBass = 'on';
        break;
      case 'PBS':
        // P.BASS / Bass Enhancer: 00 off, 01 on.
        if (parameter === '00') this.state.pBass = 'off';
        else if (parameter === '01') this.state.pBass = 'on';
        break;
      case 'FWV':
        this.state.firmware = String(parameter || '').trim() || null;
        break;
      case 'TUN': {
        // Tuning: la risposta è <band><5 cifre>. FM in unità da 0.01 MHz
        // (es. F10000 = 100.00 MHz), AM in kHz (es. A01071 = 1071 kHz).
        // Alcuni modelli DAB rispondono in un formato diverso: in quel caso
        // si conserva la stringa grezza per la UI.
        const value = String(parameter || '').trim().toUpperCase();
        const match = /^([A-Z])(\d{5})$/.exec(value);
        if (match) {
          const band = match[1] === 'A' ? 'AM' : match[1] === 'F' ? 'FM' : match[1];
          const raw = parseInt(match[2], 10);
          this.state.tunerBand = band;
          if (band === 'AM') {
            this.state.tunerFrequency = raw;
            this.state.tunerFrequencyText = raw + ' kHz';
          } else {
            this.state.tunerFrequency = raw / 100;
            this.state.tunerFrequencyText = (raw / 100).toFixed(2) + ' MHz';
          }
        } else if (value) {
          this.state.tunerFrequencyText = value;
        }
        break;
      }
      case 'PRS': {
        // Preset corrente: numero esadecimale (1..40) oppure N/A.
        const value = String(parameter || '').trim();
        if (/^[0-9A-F]+$/i.test(value)) {
          const n = parseInt(value, 16);
          this.state.tunerPreset = n > 0 ? n : null;
        } else if (/^N\/?A$/i.test(value)) {
          this.state.tunerPreset = null;
        }
        break;
      }
      case 'RDS':
        this.state.tunerRds = String(parameter || '').trim() || null;
        break;
      case 'NST':
        if (parameter.length) {
          const newStatus = PLAY_STATES[parameter[0]] || parameter[0];
          const previous = this.state.playStatus;
          this.state.playStatus = newStatus;
          // All'avvio (o al cambio) della riproduzione il firmware può
          // inviare i metadati in ritardo: se la UI non è ferma sulla lista
          // (dove NTI/NAT/NAL descrivono la voce evidenziata) li richiediamo
          // esplicitamente. Le risposte vengono accettate normalmente, quindi
          // anche i cambi traccia automatici aggiornano titolo e artista.
          if (newStatus === 'play' && previous !== 'play') {
            setTimeout(() => this.refreshNowPlaying(true), 700);
          }
        }
        break;
      case 'NTI': {
        // Mentre si naviga la lista il ricevitore descrive la voce evidenziata
        // e non il brano in ascolto: in quella finestra i metadati vanno
        // ignorati. Fuori dalla navigazione (cambio traccia automatico o
        // manuale) vanno sempre applicati.
        if ((this.state.playStatus === 'play' || this.state.playStatus === 'pause') &&
            this.metadataSuppressed()) {
          break;
        }
        const title = normalizeMeta(parameter);
        if (title === null) {
          // Valore vuoto/N/A: durante la riproduzione NON azzerare il titolo
          // (il device lo manda vuoto per qualche decimo di secondo dopo la
          // selezione, prima di aver letto i tag del file).
          const playing = this.state.playStatus === 'play' || this.state.playStatus === 'pause';
          if (!playing) this.state.title = null;
          break;
        }
        if (AUDIO_FILE_RE.test(title)) {
          // Titolo in formato nome file: è la voce evidenziata della lista,
          // non il brano in riproduzione. Si preferisce il titolo già noto,
          // altrimenti quello della voce corrispondente della lista (serve NTR
          // valido), e come ultima risorsa il nome file ripulito.
          if (this.state.title) break;
          const listed = this.listTitleForCurrentTrack();
          if (listed) {
            this.state.title = listed;
          } else if (this.state.track) {
            // NTR noto ma la lista non ha il titolo: ripuliamo il nome file.
            this.state.title = titleFromFilename(title);
          }
          // Se NTR sconosciuto (track nullo), NON accettare il nome file:
          // aspettiamo NTI corretto dal polling.
          break;
        }
        // Se abbiamo un NTR valido e la lista carica, il titolo della lista
        // è più affidabile di NTI (che in UI playback può essere stanco o
        // riferirsi all'album/cartella).
        const listedTitle = this.listTitleForCurrentTrack();
        if (listedTitle && listedTitle !== this.state.title) {
          // Manteniamo il titolo della lista, a meno che NTI non sia
          // palesemente un titolo di brano (contiene caratteri non solo
          // numerici/spazi/underscore e non è il titolo dell'album).
          const looksLikeAlbum = /^(\d{4}\s[-]\s)?[\w\s]+(FLAC|MP3|WAV|DSD|album|bustle|hedgerow)/i.test(title);
          if (!looksLikeAlbum) {
            // NTI sembra un titolo valido: aggiorniamo (es. cambio traccia auto).
            this.state.title = title;
          }
          break;
        }
        this.state.title = title;
        break;
      }
      case 'NJA': {
        // Formato: <tipo immagine><flag pacchetto><payload>
        // tipo: 0=BMP, 1=JPEG, 2=URL, n=nessuna immagine
        const imageType = parameter.charAt(0);
        const payload = parameter.slice(2);
        const now = Date.now();
        if (imageType === '2' && /^https?:\/\//i.test(payload)) {
          // Evita refresh multipli ravvicinati (es. risposta a NJA REQ)
          if (this.state.albumArtUrl !== payload || now - this.state.albumArtAt > 2000) {
            this.state.albumArtUrl = payload;
            this.state.albumArtVersion++;
            this.state.albumArtAt = now;
          }
        } else if ((imageType === '1' || imageType === '0') && /^[0-9a-f]+$/i.test(payload)) {
          const mime = imageType === '1' ? 'image/jpeg' : 'image/bmp';
          try {
            const b64 = Buffer.from(payload, 'hex').toString('base64');
            this.state.albumArtUrl = `data:${mime};base64,${b64}`;
            this.state.albumArtVersion++;
            this.state.albumArtAt = now;
          } catch (_) { /* ignora payload non valido */ }
        } else if (imageType === 'n' && !this.state.albumArtUrl) {
          // Only set to null if we don't already have a valid art URL
          this.state.albumArtUrl = null;
          this.state.albumArtVersion++;
          this.state.albumArtAt = now;
        }
        break;
      }
      case 'NAT':
        // Come NTI: ignora solo durante la navigazione della lista.
        if ((this.state.playStatus === 'play' || this.state.playStatus === 'pause') &&
            this.metadataSuppressed()) {
          break;
        }
        const artist = normalizeMeta(parameter);
        if (artist === null) {
          const playing = this.state.playStatus === 'play' || this.state.playStatus === 'pause';
          if (!playing) this.state.artist = null;
          break;
        }
        this.state.artist = artist;
        break;
      case 'NAL':
        // Come NTI: ignora solo durante la navigazione della lista.
        if ((this.state.playStatus === 'play' || this.state.playStatus === 'pause') &&
            this.metadataSuppressed()) {
          break;
        }
        const album = normalizeMeta(parameter);
        if (album === null) {
          const playing = this.state.playStatus === 'play' || this.state.playStatus === 'pause';
          if (!playing) this.state.album = null;
          break;
        }
        this.state.album = album;
        break;
      case 'NTR': {
        // NET/USB Track Info: "<traccia corrente>/<tracce totali>"
        // es. "0003/0012"; se sconosciuto il dispositivo risponde "----/----".
        const parts = parameter.split('/');
        const cur = (parts[0] || '').trim();
        const max = (parts[1] || '').trim();
        if (/^\d+$/.test(cur)) {
          this.state.track = parseInt(cur, 10);
        }
        // "----" o vuoto: NON azzerare track, il device sta solo leggendo i tag.
        if (/^\d+$/.test(max)) {
          this.state.trackTotal = parseInt(max, 10);
        }
        break;
      }
      case 'CST': {
        // CD Play Status (3 lettere): "S--", "P--", "p--", "F--", "R--"
        // 1ª lettera = play status, 2ª = repeat, 3ª = shuffle.
        const p = parameter.replace(/\s+/g, '');
        const cdState = PLAY_STATES[p.charAt(0)];
        if (cdState) {
          const changed = this.state.cdStatus !== cdState;
          this.state.cdStatus = cdState;
          // In sorgente CD lo stato di riproduzione arriva da CST, non da NST.
          if (this.state.input === '23') this.state.playStatus = cdState;
          if (changed) {
            if (cdState === 'stop' || cdState === 'end') {
              // Stop/fine: la traccia ripartirà dall'inizio.
              this.cdLastTick = null;
              this.state.cdElapsed = 0;
            } else {
              // Play/pausa: l'orologio si ferma e riparte conservando la
              // posizione nella traccia corrente.
              this.cdLastTick = cdState === 'play' ? Date.now() : null;
            }
          }
        }
        this.state.cdRepeat = p.charAt(1) || null;
        this.state.cdShuffle = p.charAt(2) || null;
        break;
      }
      case 'DST': {
        // Current disc status notice:
        // 00 = nessun disco, 04 = CD audio, 07 = CD MP3, FF = sconosciuto.
        const code = parameter.trim().toUpperCase();
        const disc = { '00': 'none', '04': 'audio', '07': 'mp3', 'FF': 'unknown' }[code] || 'unknown';
        const prev = this.state.cdDisc;
        this.state.cdDisc = disc;
        if (disc === 'none') {
          // Nessun disco: il contatore tracce non è più valido.
          this.state.cdTrack = null;
          this.state.cdTrackKnown = false;
          this.state.cdElapsed = 0;
          this.cdLastTick = null;
        } else if (prev !== disc) {
          // Disco appena inserito: si riparte dalla traccia 1.
          this.state.cdTrack = 1;
          this.state.cdTrackKnown = true;
          this.state.cdElapsed = 0;
          this.cdLastTick = Date.now();
        }
        break;
      }
      case 'CTM': {
        // CD Time Info: "mm:ss/mm:ss" (elapsed/total)
        this.state.cdTime = parameter.trim() || null;
        break;
      }
      case 'NTM':
        this.state.time = parameter;
        break;
      case 'NFI': {
        // NET/USB File Info
        // Format: FORMAT/SAMPLE_FREQUENCY/BITRATE (separated by '/')
        // es. "FLAC/192000/24" o "MP3/44100/320"
        const parts = parameter.split('/');
        this.state.fileFormat = parts[0] || null;
        this.state.sampleFrequency = parts[1] || null;
        this.state.bitRate = parts[2] || null;
        break;
      }
      case 'TFR': {
        // Il ricevitore risponde con cifre esadecimali a lunghezza variabile,
        // es. "B+4T+A" (bassi +4, alti +10) oppure "B-2T00".
        const bass = /B([+-]?)([0-9A-Fa-f]{1,2})/.exec(parameter);
        const treble = /T([+-]?)([0-9A-Fa-f]{1,2})/.exec(parameter);
        if (bass) {
          const n = parseInt(bass[2], 16);
          this.state.bass = bass[1] === '-' ? -n : n;
        }
        if (treble) {
          const n = parseInt(treble[2], 16);
          this.state.treble = treble[1] === '-' ? -n : n;
        }
        break;
      }
      case 'SLP':
        this.state.sleep = parameter;
        break;
      case 'DIM':
        this.state.dimmer = parameter;
        break;
      case 'DGF':
        // Filtro digitale del DAC: '00' Slow, '01' Sharp, '02' Short.
        this.state.digitalFilter = String(parameter || '').trim().toUpperCase() || null;
        break;
      case 'NLT': {
        // NET/USB List Title Info
        // Format: xxuycccciiiillsraabbss + titleBar
        //   u    = UI type (0 lista, 2 riproduzione, 3 popup)
        //   cccc = current cursor position (HEX)
        //   iiii = number of list items (HEX)
        //   ll   = number of layers (HEX)
        // Il HM86D tronca alcune risposte a 20 caratteri: si leggono i campi
        // disponibili invece di scartare tutto.
        if (parameter.length >= 3) {
          this.state.listUiType = parameter.charAt(2);
        }
        if (parameter.length >= 14) {
          const cursorPos = parseInt(parameter.substring(4, 8), 16);
          const numberOfItems = parseInt(parameter.substring(8, 12), 16);
          const numberOfLayers = parseInt(parameter.substring(12, 14), 16);
          const titleBar = parameter.substring(22);
          const cleanTitle = titleBar.replace(/[\x00-\x1F]/g, '').trim();
          this.state.listCursor = isNaN(cursorPos) ? this.state.listCursor : cursorPos;
          this.state.listNumberOfItems = isNaN(numberOfItems) ? 0 : numberOfItems;
          this.state.listNumberOfLayers = isNaN(numberOfLayers) ? 0 : numberOfLayers;
          // In UI "playback" il NLT descrive il brano in riproduzione, non la
          // lista: il layer di navigazione non va aggiornato da lì.
          if (!isNaN(numberOfLayers) && numberOfLayers > 0 &&
              this.state.listUiType !== '2') {
            this.state.listLayers = numberOfLayers;
            this.state.listLayer = numberOfLayers;
          }
          if (cleanTitle && cleanTitle !== this.state.title) {
            // Durante la riproduzione, NLT descrive l'album/cartella in riproduzione
            // (non il brano): non sovrascrivere il titolo del brano che viene da NTI.
            if (!(this.state.playStatus === 'play' || this.state.playStatus === 'pause')) {
              this.state.title = cleanTitle;
            }
          }
        }
        break;
      }
      case 'NLS': {
        // NET/USB List Info
        // Format: <type><line><property>-<data>
        // type: U=Unicode, A=ASCII, C=Cursor, P=Page
        // line: 0-9 (1st to 10th line)
        // property: -=no, 0=playing, A=artist, B=album, F=folder, M=music, etc.
        const infoType = parameter.charAt(0);
        const lineChar = parameter.charAt(1);
        const property = parameter.charAt(2);
        const listedData = parameter.substring(3);
        
        if (infoType === 'U' || infoType === 'A') {
          // Unicode or ASCII list item
          const lineNum = parseInt(lineChar, 10);
          if (!isNaN(lineNum) && listedData) {
            // Con una lista completa già caricata (NLA), le righe NLS che il
            // dispositivo invia alla riconnessione non devono sovrascrivere
            // titoli e icone: aggiorna solo l'indicatore di riproduzione.
            if (this.state.listComplete && this.state.listItems &&
                this.state.listItems[lineNum]) {
              const cur = this.state.listItems[lineNum];
              if (property === '0') cur.iconid = '36';
              else if (cur.iconid === '36') cur.iconid = (cur.icontype === 'F') ? '29' : '2d';
              this.emit('nla', {
                items: this.state.listItems,
                total: this.state.listTotal,
                complete: true,
              });
              break;
            }
            // First line of a new list: drop previous items so tracks from
            // a parent folder don't linger when going back.
            // Skip the reset if the full XML list (NLA) has already been loaded,
            // so NLS lines arriving right after NLA don't wipe the complete set.
            if (lineNum === 0 && !this.state.listComplete) {
              this.state.listItems = [];
              this.state.listComplete = false;
            }
            if (!this.state.listItems) {
              this.state.listItems = [];
            }
            // Ensure array is large enough
            while (this.state.listItems.length <= lineNum) {
              this.state.listItems.push({ title: '', iconid: '', selectable: true });
            }
            this.state.listItems[lineNum] = {
              id: lineNum,
              title: listedData,
              iconid: property === 'F' ? '29' : (property === '0' ? '36' : '2d'),
              icontype: property === 'F' ? 'F' : 'M',
              layers: this.state.listLayer,
              selectable: true
            };
            const total = this.state.listTotal;
            this.state.listComplete = isListComplete(this.state.listItems, total);
            const complete = this.state.listComplete;
            this.emit('nla', {
              items: this.state.listItems,
              total: total,
              complete: complete
            });
          }
        } else if (infoType === 'C') {
          // Cursor info
          this.state.listCursor = parameter.substring(4);
        } else if (infoType === 'P') {
          // Page info
          this.state.listPage = parameter.substring(4);
        }
        break;
      }
      case 'NSV':
        this.state.networkService = parameter;
        break;
      case 'NLU': {
        // NET/USB List Item Update - contains index and total count
        // Format: "IIIINNNN" where IIII = index (0-based), NNNN = total count
        const idxCode = parameter.substring(0, 4);
        const numCode = parameter.substring(4, 8);
        const idx = parseInt(idxCode, 16);  // 0-based track index
        const total = parseInt(numCode, 16);  // total number of tracks

        if (!this.state.listItems) {
          this.state.listItems = [];
        }
        // L'indice corrente non aggiunge voci: i titoli arrivano da NLS/NLA.
        // Non vanno creati segnaposto vuoti, altrimenti la lista sembrerebbe
        // completa solo perché l'array è lungo quanto il totale.
        this.state.listIndex = isNaN(idx) ? this.state.listIndex : idx;
        if (!isNaN(total)) this.state.listTotal = total;
        const complete = isListComplete(this.state.listItems, this.state.listTotal);
        this.state.listComplete = complete;
        this.emit('nla', {
          items: this.state.listItems,
          total: this.state.listTotal,
          complete: complete
        });
        break;
      }
case 'NLA': {
        // NET/USB List Info with XML - contain all tracks
        const xmlStart = parameter.indexOf('<');
        if (xmlStart >= 0) {
          const xml = parameter.substring(xmlStart);
          this.state.listXml = xml;
          // Try to extract item titles using simple regex
          // Parse items with their IDs and icons
    const itemRegex = /<item\b([^>]*)\/?>/gi;
    const items = [];
    let m;
    let idx = 0;
    while ((m = itemRegex.exec(xml)) !== null) {
      const attrs = m[1];
      const titleMatch = /title="([^"]*)"/i.exec(attrs);
      const iconMatch = /iconid="([^"]*)"/i.exec(attrs);
      const selectableMatch = /selectable="([^"]*)"/i.exec(attrs);
      const icontypeMatch = /icontype="([^"]*)"/i.exec(attrs);
      
      const title = titleMatch ? titleMatch[1] : '';
      const iconid = iconMatch ? iconMatch[1] : '';
      const selectable = selectableMatch ? selectableMatch[1] : '1';
      const icontype = icontypeMatch ? icontypeMatch[1] : '';
      
      if (title) {
        items.push({ 
          id: idx, 
          title: title, 
          iconid: iconid,
          icontype: icontype,
          layers: this.state.listReqLayer || this.state.listLayer,
          selectable: selectable === '1'
        });
      }
      idx++;
    }
    
    // Store total items from the XML
    const totalMatch = /totalitems="([^"]*)"/i.exec(xml);
    const total = totalMatch ? parseInt(totalMatch[1], 10) : items.length;
    
    // Always replace the list when the device answers OK. This guarantees
    // the full USB content on first connect and prevents stale tracks from
    // staying behind when going back to a parent folder.
    if (xml.indexOf('status="ok"') >= 0) {
      this.state.listItems = items;
      this.state.listTotal = total;
      this.state.listComplete = true;
      this.emit('nla', {
        items: items,
        total: total,
        complete: true
      });
    } else {
      // Richiesta rifiutata (tipicamente "unsupported at this moment" mentre
      // il dispositivo è in UI riproduzione): non svuotare la lista già
      // caricata, altrimenti la UI perde le voci presenti.
      this.logLine('<<', 'NLA rifiutata: la lista resta quella corrente');
    }
        }
        break;
      }
      default:
        break;
    }

    this.emit('message', msg);
    this.emit('state', this.state);
  }

  status() {
    return {
      host: this.host,
      port: this.port,
      connected: this.connected,
      connecting: this.connecting,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Lettore CD integrato
  // ---------------------------------------------------------------------------
  // Il Pioneer HM86D non comunica il numero di traccia del CD via eISCP: in
  // sorgente CD il dispositivo non risponde a NTR né a CTM, ma solo a CST
  // (stato di riproduzione) e DST (disco inserito). Il contatore delle tracce
  // viene quindi tenuto dal controller e aggiornato sui comandi di skip
  // inviati al dispositivo (CCD SKIP.F / CCD SKIP.R).
  cdEnsureTrack() {
    if (!this.state.cdTrackKnown || !this.state.cdTrack) {
      this.state.cdTrack = 1;
      this.state.cdTrackKnown = true;
    }
    return this.state.cdTrack;
  }

  cdSkip(delta) {
    const current = this.cdEnsureTrack();
    this.state.cdTrack = Math.max(1, current + delta);
    this.state.cdTrackKnown = true;
    // La nuova traccia riparte da zero.
    this.state.cdElapsed = 0;
    this.cdLastTick = Date.now();
    this.emit('state', this.state);
    return this.state.cdTrack;
  }

  cdSetTrack(value) {
    const n = parseInt(value, 10);
    if (isNaN(n)) return this.state.cdTrack;
    this.state.cdTrack = Math.max(1, n);
    this.state.cdTrackKnown = true;
    this.state.cdElapsed = 0;
    this.cdLastTick = Date.now();
    this.emit('state', this.state);
    return this.state.cdTrack;
  }

  // Riceve dal browser le durate delle tracce CD (MusicBrainz) per poter
  // calcolare l'avanzamento automatico del contatore.
  setCdTracklist(tracks) {
    const list = Array.isArray(tracks) ? tracks : [];
    this.state.cdTracklist = list.map((t) => {
      const ms = Number(t && (t.durationMs !== undefined ? t.durationMs : t.ms));
      return isFinite(ms) && ms > 0 ? ms : 0;
    });
    // Durata media delle tracce con durata nota: serve come stima per le
    // tracce per cui MusicBrainz non pubblica la lunghezza.
    const known = this.state.cdTracklist.filter((d) => d > 0);
    this.state.cdAvgDuration = known.length
      ? Math.round(known.reduce((a, b) => a + b, 0) / known.length)
      : 0;
    this.state.cdElapsed = 0;
    this.cdLastTick = Date.now();
    this.emit('state', this.state);
    return this.state.cdTracklist;
  }

  // ---------------------------------------------------------------------------
  // Modalità di ascolto, tono e ripetizione
  // ---------------------------------------------------------------------------
  setListeningMode(code) {
    const value = String(code || '').toUpperCase();
    if (!/^[0-9A-F]{2}$/.test(value)) return false;
    this.state.listeningMode = value;
    this.emit('state', this.state);
    return this.send('LMD', value);
  }

  // Music Optimizer (MOT) e Phase Matching Bass (PMB): stato ottimistico,
  // confermato dalla query inviata subito dopo dal server.
  toggleMusicOptimizer() {
    const next = this.state.musicOptimizer === 'on' ? 'off' : 'on';
    this.state.musicOptimizer = next;
    this.emit('state', this.state);
    return this.send('MOT', next === 'on' ? '01' : '00');
  }

  togglePhaseMatchingBass() {
    const next = this.state.phaseMatchingBass === 'on' ? 'off' : 'on';
    this.state.phaseMatchingBass = next;
    this.emit('state', this.state);
    return this.send('PMB', next === 'on' ? '01' : '00');
  }

  // Repeat / shuffle: per il CD lo stato arriva da CST (2ª e 3ª lettera),
  // per NET/USB il firmware non espone una query e si mantiene una stima.
  toggleRepeat() {
    if (this.state.input === '23') {
      const next = this.state.cdRepeat === 'R' ? '1' : this.state.cdRepeat === '1' ? '-' : 'R';
      this.state.cdRepeat = next;
      this.emit('state', this.state);
      return this.send('CCD', 'REPEAT');
    }
    this.state.netRepeat = !this.state.netRepeat;
    this.emit('state', this.state);
    return this.send('NTC', 'REPEAT');
  }

  toggleShuffle() {
    if (this.state.input === '23') {
      const next = this.state.cdShuffle === 'S' ? '-' : 'S';
      this.state.cdShuffle = next;
      this.emit('state', this.state);
      return this.send('CCD', 'RANDOM');
    }
    this.state.netShuffle = !this.state.netShuffle;
    this.emit('state', this.state);
    return this.send('NTC', 'RANDOM');
  }
}

// ---------------------------------------------------------------------------
// Wake-on-LAN
// ---------------------------------------------------------------------------

async function wakeOnLan(mac, broadcast = null) {
  const cleaned = mac.replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length !== 12) throw new Error('Invalid MAC address');
  const bytes = cleaned.match(/../g).map((x) => parseInt(x, 16));
  const buf = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < 6; j++) buf[6 + i * 6 + j] = bytes[j];
  }
  const targets = broadcast
    ? [broadcast]
    : ['255.255.255.255', '192.168.100.255'];

  const sendTo = (target) => new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      try { s.close(); } catch (_) {}
      resolve(err ? { ok: false, target, error: err.code || err.message } : { ok: true, target });
    };
    s.once('error', finish);
    s.bind(() => {
      try { s.setBroadcast(true); } catch (e) { return finish(e); }
      s.send(buf, 9, target, (err) => finish(err));
    });
  });

  const results = await Promise.all(targets.map(sendTo));
  const good = results.find((r) => r.ok);
  if (good) return { ok: true, results };
  const err = new Error('WoL failed: ' + results.map((r) => r.target + ' ' + r.error).join('; '));
  err.results = results;
  throw err;
}

// ---------------------------------------------------------------------------
// Discovery (UDP, comando ECNQSTN)
// ---------------------------------------------------------------------------
// Il ricevitore risponde in broadcast con:
//   !<categoria>ECN<modello>/<porta>/<area>/<identificatore>
// Si inviano le due varianti usate dai dispositivi Onkyo (!x) e Pioneer (!p).
function discoverEiscp(options = {}) {
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 1800;
  const targets = Array.isArray(options.targets) && options.targets.length
    ? options.targets
    : ['255.255.255.255'];

  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const found = new Map();
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      try { socket.close(); } catch (_) {}
      resolve([...found.values()]);
    };

    socket.on('message', (buf, rinfo) => {
      try {
        const msg = extractMessage(buf);
        if (!msg || msg.code !== 'ECN') return;
        const parts = String(msg.parameter || '').split('/');
        const model = (parts[0] || '').trim() || 'unknown';
        const port = parseInt(parts[1], 10) || DEFAULT_PORT;
        const area = (parts[2] || '').trim();
        const identifier = (parts[3] || '').trim();
        const key = identifier || rinfo.address + ':' + port;
        found.set(key, {
          host: rinfo.address,
          port,
          model,
          area,
          identifier: identifier || null,
        });
      } catch (_) { /* pacchetto non valido: ignora */ }
    });

    socket.on('error', finish);
    socket.bind(() => {
      try { socket.setBroadcast(true); } catch (_) {}
      const packets = [
        buildPacket('ECN', 'QSTN', 'x'),
        buildPacket('ECN', 'QSTN', 'p'),
      ];
      for (const target of targets) {
        for (const packet of packets) {
          try { socket.send(packet, DEFAULT_PORT, target); } catch (_) {}
        }
      }
    });

    setTimeout(finish, timeout).unref?.();
  });
}

// ---------------------------------------------------------------------------
// Raw probe (for diagnostics)
// ---------------------------------------------------------------------------

function probeTcp(host, port = DEFAULT_PORT, timeout = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (_) {}
      resolve({ ...result, host, port, ms: Date.now() - started });
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish({ ok: true }));
    socket.once('timeout', () => finish({ ok: false, error: 'ETIMEDOUT' }));
    socket.once('error', (err) => finish({ ok: false, error: err.code || err.message }));
    socket.connect(port, host);
  });
}

module.exports = {
  EiscpClient,
  buildPacket,
  extractMessage,
  probeTcp,
  wakeOnLan,
  discoverEiscp,
  INPUTS,
  LISTENING_MODES,
  NETWORK_SERVICES,
  DEFAULT_PORT,
  hex2,
  tonePart,
};
