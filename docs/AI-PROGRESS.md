# AI Progress Log — Pioneer HM86D Controller

Documento di handover per le sessioni AI future: cosa è stato fatto, come è stato
verificato, cosa resta da fare e dove. Da leggere **insieme** a `AGENTS.md`
(architettura, convenzioni, checklist).

> Stato al **12 novembre 2026** · ultimo commit di riferimento: `c0a2688`
> ("feat: standalone Tauri desktop app + reliable list navigation") + i commit
> descritti in questo documento.

---

## 1. Obiettivo della sessione

Integrare nel progetto `pioneer` (web app + app desktop Tauri) le funzionalità
della app iOS **"ControlApp for Pioneer SX-N30"** (chiusa, non modificabile:
bundle `com.onkyo.pioneer.sxn30controlapp`, basata su Onkyo Remote 3).

Vincoli decisi con l'utente:

- tutto dentro il progetto `pioneer` (niente app iOS qui: sarà un progetto separato);
- mantenere il comportamento esistente e non reintrodurre i bug già risolti;
- il dispositivo target è il **Pioneer X-HM86D** → le funzioni non supportate
  devono essere **nascoste o saltate**, non mostrate in modo rotto.

## 2. Analisi dell'app iOS (fatto all'inizio della sessione)

| Aspetto | Esito |
|---|---|
| Modificabilità | **Impossibile**: app chiusa, firmata, nessun plugin/API → usable solo come riferimento di protocollo |
| Protocollo | eISCP TCP 60128 + discovery UDP `ECNQSTN` + NRI (XML) + SSDP/UPnP/DLNA |
| Wake-on-LAN | **Assente** nell'app iOS (si affida al Network Standby) → il WOL resta una feature solo di questo progetto |
| Famiglie di comandi osservate | main `PWR/MVL/AMT/SLI/TUN/PRS/NTC`, zone2 `ZPW/ZMT/ZVL/SLZ/ZBL/TUZ/PRZ/NTZ`, zone3/4, audio `LMD/TFR/TFW/TFH/TCT/TSR/TSB/TSW/CTL/SWL/SW2/SLA`, CD `CST/DST/CTM/CCD`, CEC/OSD `CAP*/OSD*/DIM/DIF` |

### Decisione di scoping (feature matrix)

| Funzione dell'app iOS | Stato | Motivazione |
|---|---|---|
| Discovery ricevitori | ✅ implementata | `ECNQSTN` è universale e utile |
| Feature detection | ✅ implementata | `state.supported` |
| Listening mode (`LMD`) | ✅ implementata | supportata dall'HM86D |
| Tuner FM/DAB (`TUN`/`PRS`/`RDS`) | ✅ implementata | l'HM86D ha FM e DAB |
| Tone extra (`MOT`/`PMB`) | ✅ implementata | supportate dall'HM86D |
| Seek / repeat / shuffle | ✅ implementata | `NTC FF/REW/REPEAT/RANDOM`, `CCD REPEAT/RANDOM` |
| Network service (`NSV`) | ✅ implementata | il firmware lo espone |
| Firmware / device info | ✅ implementata | `FWV` + modello da `ECN` |
| Zone 2/3/4, RI, speaker levels | ❌ esclusa | l'X-HM86D è stereo senza zone |
| HDMI CEC/ARC, OSD su TV | ❌ esclusa | l'X-HM86D non ha uscita HDMI |
| UPnP/DLNA (streaming diretto) | ❌ esclusa | enorme, fuori scope; la riproduzione DLNA resta al ricevitore |

## 3. Cosa è stato implementato (diff completo)

### `eiscp.js` (+269 righe)

- `LISTENING_MODES` (LMD) e `NETWORK_SERVICES` (NSV): cataloghi condivisi con il frontend.
- **Discovery**: `discoverEiscp({ timeout, targets })` → UDP 60128, invia `!xECNQSTN` e
  `!pECNQSTN`, parsa `!cECN<modello>/<porta>/<area>/<id>`, dedup per identificativo.
  Esportato da `module.exports`.
- **Feature detection**: in `handleMessage()` ogni risposta imposta
  `state.supported[code] = true`; una risposta `NAK`/`ERROR` imposta `false`.
  `setHost()` azzera la mappa (le capacità sono legate al dispositivo).
- **Nuovi campi di stato**: `musicOptimizer`, `phaseMatchingBass`, `firmware`,
  `tunerBand`, `tunerFrequency`, `tunerFrequencyText`, `tunerPreset`, `tunerRds`,
  `netRepeat`, `netShuffle`, `deviceModel`, `deviceArea`, `supported`.
- **Nuovi case in `handleMessage()`**: `MOT` (`00`/`01`), `PMB` (`00`/`01`), `FWV`,
  `TUN` (parsing `<banda><5 cifre>`: `F10000` → 100.00 MHz, `A01071` → 1071 kHz),
  `PRS` (preset esadecimale), `RDS`.
- **Polling**: `queryAll()` aggiunge `MOT`, `PMB`, `FWV`; il polling da 10 s
  interroga `LMD`, `MOT`, `PMB` e, con sorgente `24`/`33`, anche `TUN`, `PRS`,
  `NTI`, `NAT`. Il cambio sorgente (`SLI`) triggera le query del tuner.
- **Metodi di azione**: `setListeningMode()`, `toggleMusicOptimizer()`,
  `togglePhaseMatchingBass()`, `toggleRepeat()`, `toggleShuffle()` (stato
  ottimistico, con per il CD lo stato reale letto da `CST`).
- Reset di `netRepeat`/`netShuffle` al cambio sorgente.

### `server.js` (+155 righe, poi build stamp)

- Import di `discoverEiscp`, `LISTENING_MODES`, `NETWORK_SERVICES`.
- Costanti `MEDIA_INPUTS` (NET/USB/AirPlay) e `REPEAT_INPUTS` (+ CD) usate per
  validare le azioni `seek` / `repeat` / `shuffle`.
- Info dispositivo: alla connessione interroga il modello via UDP
  (`state.deviceModel`, `state.deviceArea`), una volta per connessione.
- `GET /api/discover?timeout=` → `{ devices[], currentHost, currentPort }`.
- `POST /api/host` azzera la richiesta di info dispositivo.
- `POST /api/command`: nuove azioni `listeningMode`, `musicOptimizer`,
  `phaseMatchingBass`, `tuner` (`up`/`down`/`band`/`direct`), `tunerPreset`
  (`up`/`down`/1..40), `rds` (`00`/`01`/`02`/`up`), `seek` (`forward`/`backward`),
  `repeat`, `shuffle`, `firmware`. Ogni azione fa una `QSTN` di conferma dopo
  250–600 ms.
- `GET /api/state` espone anche `listeningModes`, `networkServices` e `build`.
- **Build stamp**: `BUILD_INFO = { version (package.json), buildTime (mtime più
  recente di server.js/eiscp.js/public/index.html), node }` → serve a capire
  se l'app in esecuzione è l'ultima versione.

### `public/index.html` (+417 righe)

- CSS: `.hidden`, `.transport-extra`/`.extra-btn`, pannello tuner
  (`.tuner-display`, `.tuner-btn`, `.tuner-band`, `.tuner-hint`), `.tone-extras`/
  `.toggle-row`, `.net-service`, `.device-info`, `.discover-list`/`.discover-item`.
- HTML: riga seek/repeat/shuffle nel pannello Riproduzione, pannello **Tuner**,
  toggle **Music Optimizer** / **Phase Matching Bass** nel pannello Toni,
  pannello **Modalità di ascolto**, riga servizio di rete, pulsante
  **"Trova ricevitore"** + `#deviceInfo` + `#buildInfo` nella diagnostica,
  versione nel `#brandSub`.
- JS: `renderListeningMode()`, `renderTuner()`, `renderToneExtras()`,
  `renderTransportExtra()`, `renderNetService()`, `renderDeviceInfo()`,
  `renderBuildInfo()`; helper `isConnected()`, `isMediaSource()`,
  `isCdSourceCode()`, `isTunerSource()`.
- Bug fix collateral: `fetchLyrics()` deduplica le richieste in corso con
  `lyricsPending` (prima ogni evento `state` rilanciava la ricerca lyrics).

### Documentazione

- `AGENTS.md`: §3.2 (discovery/capacità), §3.3 (nuovi pannelli), §4 (tabella
  comandi: `LMD`, `MOT`, `PMB`, `TUN`, `PRS`, `RDS`, `FWV`, `ECN`), §5 (endpoint
  `/api/discover` + nuove azioni), §6 (convenzioni sui pannelli condizionali),
  §7 (4 nuove righe "problemi risolti"), §8 (checklist 15-17), §12.3/12.4
  (spunti implementati vs esclusi).
- `README.md`: nuove sezioni "Device discovery", "Capability detection",
  "Listening mode, tuner and tone extras", API aggiornato, note di compatibilità.

## 4. Formati eISCP verificati (fonti consultate)

| Comando | Formato | Fonte |
|---|---|---|
| `LMD` | `00` Stereo, `01` Direct, `02` Surround, `0F` Mono, `11` Pure Audio, `80` Auto Surround | `onkyo-eiscp/commands/main/LMD.yaml` |
| `MOT` | `00` off, `01` on, `QSTN` | `commands/main/MOT.yaml` |
| `PMB` | `00` off, `01` on, `TG` | `commands/main/PMB.yaml` |
| `TUN` | `UP`/`DOWN`/`BAND`/`DIRECT`; risposta `<banda><5 cifre>` | `commands/main/TUN.yaml`, `aiopioneer/decoders/tuner.py` (`TunerFMFrequency`: 1 step = 0.01 MHz, `code_zfill=5`), `onpc/TuningCommandMsg.java` |
| `PRS` | `UP`/`DOWN`, numero esadecimale 1..40 | `commands/main/PRS.yaml` |
| `RDS` | `00` radio text, `01` PTY, `02` TP, `UP` | `commands/main/RDS.yaml` |
| `FWV` | `QSTN` | `commands/main/FWV.yaml` |
| `NTC` (extra) | `FF`, `REW`, `REPEAT`, `RANDOM` | `commands/dock/NTC.yaml` |
| `CCD` (extra) | `REPEAT`, `RANDOM` | `commands/main/CCD.yaml` |
| Discovery | `!xECNQSTN` e `!pECNQSTN` (UDP 60128) → `!cECN<modello>/<porta>/<area>/<id>` | `onkyo-eiscp/eiscp/core.py`, `onpc/BroadcastResponseMsg.java` |

Riferimenti clonati **fuori** dal repo (non versionati):
`~/…/opencode/onkyo-eiscp`, `~/…/opencode/onpc`, `~/…/opencode/aiopioneer`.

## 5. Come verificare (riproducibile)

### A. Senza hardware (simulatore incluso nel repo)

```bash
# terminale 1 — ricevitore finto
node test/fake-eiscp.js

# terminale 2 — server
DEVICE_HOST=127.0.0.1 DEVICE_PORT=60129 HTTP_PORT=3100 node server.js

# terminale 3 — browser
open http://127.0.0.1:3100
```

Varianti: `FAKE_INPUT=2B` (NET), `FAKE_INPUT=23` + `FAKE_CST=P-R` (CD).
Il simulatore logga ogni pacchetto ricevuto (`RX LMD 01`, `RX TUN UP`, …).

### B. Con hardware (X-HM86D)

```bash
./stop.sh && ./launch.sh
open http://localhost:3000
```

Checklist rapida: badge "Connesso" → FM/DAB mostra il pannello Tuner → cambia
modalità di ascolto → verificare `LMD` nel log eISCP → "Trova ricevitore" →
il modello deve comparire nell'elenco.

### C. Controlli statici (obbligatori)

```bash
node --check eiscp.js
node --check server.js
# JS inline del frontend:
node -e "const fs=require('fs');const h=fs.readFileSync('public/index.html','utf8');fs.writeFileSync('/tmp/inline.js',h.match(/<script>([\s\S]*?)<\/script>/)[1])"
node --check /tmp/inline.js
```

### D. Test browser (Playwright, usato in questa sessione)

Playwright è installato **fuori** dal repo (in `~/…/opencode/pwtest`) per non
aggiungere dipendenze al progetto. Il browser si lancia con:

```js
chromium.launch({ executablePath: process.env.HOME +
  '/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' })
```

Cosa è stato verificato: nessun `pageerror`, pannelli visibili/nascosti corretti
per FM / NET / CD, comandi effettivamente inviati al dispositivo, nessun
overflow orizzontale a 390 px e 820 px, screenshot desktop/mobile.

## 6. Risultati dei test con l'hardware reale

Avvio della app desktop ricompilata (build del 12/11/2026), contro l'X-HM86D
reale (`192.168.100.6`):

- connessione eISCP: **OK**; modello rilevato via ECN: **`HM86D`**;
  firmware: **`2161000000000011`**; volume 10, sorgente `2A` (USB rear).
- comandi supportati dal firmware: `AMT, CST, DGF, DIM, DST, FWV, MVL, NAL,
  NAT, NFI, NJA, NLA, NLS, NLT, NTI, PWR, SLI, SLP, TFR`.
- **`LMD`, `MOT`, `PMB` non hanno risposto** con questo firmware (il ricevitore
  era in standby): i pannelli corrispondenti restano quindi **nascosti**, come
  progettato dalla feature detection. Da riverificare con il ricevitore acceso:
  se rispondono, i toggle compaiono; se no, è il comportamento corretto.
- `TUN`/`PRS` non sono stati interrogati perché la sorgente attiva non era il
  tuner (vengono interrogati solo con `24`/`33`).

## 7. Stato del desktop app

Ricompilato con `./scripts/build-app.sh` (Rust + Tauri 2, ~1 min):

```
desktop/src-tauri/target/release/bundle/macos/Pioneer Controller.app   (145.54 MiB)
desktop/src-tauri/target/release/bundle/dmg/Pioneer Controller_2.0.0_aarch64.dmg (47.20 MiB)
```

Verificato che il bundle contiene il codice nuovo (`grep discoverEiscp` su
`Contents/Resources/resources/`).

Avvio: `open "desktop/src-tauri/target/release/bundle/macos/Pioneer Controller.app"`.
Il server interno sceglie una porta libera su `127.0.0.1` (es. 58307) e scrive
il log in `~/Library/Logs/com.andrea.pioneer/server.log`.

## 8. Come capire se l'app in esecuzione è l'ultima versione

- **Diagnostica → riga build**: `App v2.0.0 · build <data> · Node <ver>`.
- **Testo in alto a sinistra**: `eISCP Network Controller · v2.0.0`.
- **API**: `GET /api/state` → campo `build: { version, buildTime, node }`.
- Confronto rapido con il sorgente: la `buildTime` è la mtime più recente di
  `server.js` / `eiscp.js` / `public/index.html` (quindi cambia a ogni build
  desktop, perché `prepare-resources.sh` ricopia i file).

## 9. Prossimi passi possibili (non fatti)
1. **Verifica hardware con il ricevitore acceso**: capire se `LMD`/`MOT`/`PMB`
   rispondono (e in tal caso tarare i valori della modalità di ascolto).
2. **Sintonizzazione diretta**: `TUN DIRECT` + cifre per inserire una frequenza
   precisa (formato non completamente documentato → procedere con cautela).
3. **Auto power off** (`APD`) e `DIF` (info display), se supportati.
4. **Test automatici in CI**: portare il simulatore in `test/` con `node:test`
   (il simulatore c'è già, mancano solo gli assert).
5. **Progetto separato (NON in questo repo)**: app iOS con ricerca testi.
   Requisiti da rispettare: nuovo progetto, nessuna modifica a `pioneer`,
   riuso dell'endpoint `/api/lyrics` o di un proxy equivalente.

## 11. Sessione recente — copertine, P.BASS, navigazione USB

### Modifiche

- **Copertina album (cover art)**:
  - `server.js`: al cambio traccia su USB/NET azzera l'art stantia e richiede `NJA REQ`. `GET /api/art` prova nell'ordine: URL `NJA`, `/album_art.cgi` del ricevitore (`folder.jpg`/`folder.png`), ricerca online per artista+album (iTunes → Deezer → Cover Art Archive, disattivabile con `ONLINE_COVER=0`). Fallback corretto da `state.host` a `client.host`. Restituisce 404 se `playStatus` non è `play`/`pause`.
  - `public/index.html`: `isPlaybackActive()` — non chiede né mostra alcuna cover finché non c'è riproduzione attiva (evita cover a caso durante la navigazione cartelle).
- **P.BASS / Bass Enhancer (`PBS`)**:
  - `eiscp.js`: nuovo campo `state.pBass`, parsing risposta `PBS` (`00` off, `01` on), `PBS QSTN` in polling e `queryAll()`.
  - `server.js`: azione `/api/command` → `pBass` (`on`/`off`/`toggle`), invia `PBS 01`/`PBS 00`, riverifica con `PBS QSTN` dopo 300 ms.
  - `public/index.html`: switch `#pBassBtn` (`.toggle-row` ON/OFF) sotto il filtro DAC, visibile solo se `state.supported.PBS` è true, click invia `command('pBass', 'toggle')`.
- **Navigazione tracklist USB**:
  - `public/index.html`: rimossi i bottoni ↑ Up e ↓ Down, le funzioni `listUp()`/`listDown()` e i relativi listener. Rimangono solo **← Back** e **↻ Refresh**.
  - `fake-eiscp.js`: aggiunta risposta `PBSQSTN: '01'`.

### Verifica

- `node --check server.js`, `eiscp.js`, `public/index.html` (inline JS): OK.
- Test con simulatore: `PBS` richiesto e risposto, `/api/art` restituisce 404 con `playStatus=stop`.
- App desktop ricompilata e installata su `/Applications/Pioneer Controller.app`.

## 10. File toccati in questa sessione (storico)

```
AGENTS.md            documentazione per le AI (aggiornata)
README.md            documentazione utente
eiscp.js             discovery, capability detection, LMD/MOT/PMB/TUN/PRS/RDS/FWV
server.js            /api/discover, nuove azioni /api/command, build stamp
public/index.html    pannelli tuner/ascolto/tone, seek-repeat-shuffle, discovery, build info
test/fake-eiscp.js   ricevitore finto per test senza hardware (NUOVO)
docs/AI-PROGRESS.md  questo documento (NUOVO)
```

## 12. Sessione recente — titolo/testo bloccati sul primo brano (USB/NET)

### Sintomo

Ascoltando tracce da USB (hard disk collegato) il Now Playing e i testi
restavano fermi sul primo brano: il cambio traccia (manuale o automatico) non
aggiornava né titolo né artista, quindi nemmeno la ricerca dei testi.

### Causa

La protezione contro la navigazione delle cartelle (`npSnapshot`) apriva una
finestra di soli 500 ms alla transizione `NST=play` e poi bloccava ogni
`NTI`/`NAT`/`NAL` per tutta la riproduzione. I metadati dei brani successivi
(che il ricevitore invia spontaneamente al cambio traccia) venivano quindi
scartati; le query `NTI/NAT/NAL QSTN` inviate dal timer arrivavano dopo che
`npSnapshot` era già true e venivano scartate anche loro.

### Soluzione

- `eiscp.js`: rimossi `npCollecting`/`npSnapshot`/`npTitle`/`npArtist`/`npAlbum`.
  Nuovo blocco esplicito `suppressNowPlaying(ms = 4000)` + `metadataSuppressed()`:
  i metadati vengono ignorati solo nella finestra aperta quando l'app manda
  comandi che cambiano la lista. Fuori da quella finestra titolo/artista/album
  si aggiornano sempre (cambi traccia automatici inclusi).
- `eiscp.js`: `refreshNowPlaying()` richiede `NTI/NAT/NAL QSTN` alla transizione
  verso `play` (dopo 700 ms) e a ogni polling di 10 s, ma solo con UI non in
  modalità lista (`listUiType !== '0'`), dove il `QSTN` descriverebbe la voce
  evidenziata.
- `server.js`: `client.suppressNowPlaying(4000)` in `/api/list/refresh`,
  ingresso in cartella (`/api/list/select` con `folder:true`) e in
  `withListMode()` (back/up/down).

### Verifica

- Test con ricevitore simulato (cambio traccia senza `NST=stop`, navigazione
  lista): il vecchio codice restava su "Track 1", il nuovo passa a "Track 2" e
  "Track 3" e ignora i metadati durante la navigazione.
- `node --check eiscp.js`, `node --check server.js`: OK.
- `npm test` (`test/now-playing.test.js`): verde.
- App desktop ricompilata (`desktop/scripts/build-app.sh`) e installata in
  `/Applications/Pioneer Controller.app`. Al primo tentativo il bundling del
  `.dmg` è fallito su `hdiutil: couldn't unmount ... Risorsa occupata` (immagine
  rimasta montata): l'`.app` era comunque già stato prodotto correttamente.

## 13. Sessione recente — tracklist incompleta al primo avvio

### Sintomo

All'avvio la tracklist USB mostrava solo le prime 4 voci della pagina (le altre
righe erano vuote); per vedere tutta la cartella bisognava premere ↻.

### Causa

`NLU` (`00060010`) allungava `state.listItems` con segnaposto vuoti fino al
totale (16) e `NLS` calcolava `listComplete = items.length >= total`: con le sole
4 righe NLS la lista risultava "completa" (4 titoli + 12 vuoti) e il watchdog
smetteva di chiedere `NLA`. In più, all'avvio l'`NLA` dopo `NTC LIST` arrivava
dopo soli 500 ms, mentre il firmware era ancora in UI riproduzione, e veniva
rifiutata (`unsupported at this moment`); la risposta di errore emetteva anche
`items: []`, rischiando di svuotare la lista nella UI.

### Soluzione

- `eiscp.js`: nuova `isListComplete(items, total)` → completa solo se tutte le
  voci hanno un titolo; usata da `NLS` e `NLU`. `NLU` non crea più segnaposto
  (memorizza `listIndex` e `listTotal`). `NLA` rifiutata non emette più una
  lista vuota e non azzera quella corrente.
- `server.js`: `requestFullList(true)` attende 900 ms dopo `NTC LIST`; il
  watchdog, se la lista è vuota/parziale e `listUiType === '2'`, forza
  `NTC LIST` (max 5 tentativi, reset a lista completa o al cambio sorgente)
  prima di richiedere `NLA`, come fa il pulsante ↻.
- `test/list-load.test.js`: verifica che NLS+NLU non marcino la lista completa,
  che l'`NLA` rifiutata non la svuoti e che l'XML completo la riempia.

### Sintomo aggiuntivo: titolo/artista che spariscono dopo la selezione

Log reale del ricevitore durante la selezione di una traccia:

```
32.88  NTI "The Myth"            <- titolo corretto
32.92  NAL ""                    <- album VUOTO (azzerava l'artista/album)
32.94  NAT ""                    <- artista VUOTO
33.98  NTI "01. The Myth.flac"   <- in lista il device manda il nome del file
35.10  NTI "The Myth" / NAT "Down" / NAL "Volume V"   <- valori corretti (2 s dopo)
```

I valori vuoti azzeravano artista/album (e a volte il titolo): la chiave dei
testi diventava tipo `" - the myth"`, quindi la ricerca non trovava nulla e il
pannello restava "Lyrics not available".

### Soluzione (metadati)

- `eiscp.js`: `normalizeMeta()` tratta `''` e `N/A` come "nessun valore":
  durante la riproduzione non azzerano più titolo/artista/album (da fermo
  vengono invece puliti). `AUDIO_FILE_RE` scarta i titoli in formato nome file
  (`01. Brano.flac`), che in modalità lista descrivono la voce evidenziata e
  non il brano in ascolto.
- `eiscp.js`: `refreshNowPlaying(force)` — con `force=true` la richiesta dei
  metadati viene fatta anche in UI lista (serve dopo la selezione).
- `server.js`: dopo la selezione di un brano e dopo skip/play vengono
  richiesti i metadati a 1,2 s e 3 s (`refreshNowPlaying(true)`).
- `test/now-playing.test.js`: nuovo test sui valori vuoti e sui nomi file.

### Verifica

- `npm test`: 2 test verdi; con il vecchio `eiscp.js` il test della lista fallisce
  (16 voci, di cui 12 vuote, `listComplete = true`).
- Prova dal vivo (ricevitore HM86D): app riaperta, la tracklist si carica da sola
  al primo avvio con **10/10 voci valorizzate** e `listComplete = true`, senza
  premere ↻ (`listItems` completo, `listUiType` `0`).
- App desktop ricompilata e installata in `/Applications/Pioneer Controller.app`.




