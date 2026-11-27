# Runbook — Cloudflare-Signalling umsetzen

Abarbeitung zu `docs/cloudflare-signalling-plan.md`. Der Plan ist die
Spezifikation; hier steht, **was in welcher Session passiert**.

Eine Session = eine Phase. Neuer Chat, Prompt:

> Arbeite Session S3 aus `docs/signalling-runbook.md` ab. Plan-Abschnitte laut
> Briefing lesen, sonst nichts.

## Regeln für jede Session

- Anfang: `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'`. „Grün“ heißt
  `fail 0` in der Ausgabe, **nicht** der Exit-Code. S1 startet auf **177
  pass** (heutiger Stand); die 177 Alt-Tests bleiben unverändert, nichts
  umbenennen oder löschen. Ab S2 gilt: `fail 0` und `pass` ≥ Zahl der
  Vorphase — weniger = Stop, erst klären.
- `pass` ≥ Vorphase allein genügt **nicht**: jede Phase mit neuen Tests führt
  ihre neuen Pfade einzeln aus (Befehl steht im Gate der Session). Fehlt eine
  Datei, läuft sie nicht oder meldet sie weniger Tests als erwartet, ist das
  Gate rot — auch bei steigendem `pass`.
- Ende: derselbe Testlauf grün **und** ein Commit
  `feat(signal): phase N <kurz>`. Rot = Phase nicht fertig, kein Weiterziehen.
- Rot = keine Commit. Getrackte Briefing-Dateien mit `git checkout --
  <Dateien>` zurücksetzen, neue (untracked) Dateien mit `rm` löschen. Der rote
  Befund geht als Notiz ins Handoff, **nicht** in `docs/signalling-smoke.md` —
  dort stehen nur grüne Gate-Zeilen. Keine WIP-Commits.
- Gates, die „protokolliert“/„belegt“ verlangen, sind Zeilen in
  `docs/signalling-smoke.md`: `- [Phase] Fall — Befehl/Auszug — Ergebnis`.
- Nur die im Briefing genannten Dateien/Plan-Abschnitte lesen. `app.js` und
  `transport/webrtc.js` nie am Stück — `module_report` → `read_symbol`.
- Nicht lesen: `guide.html`, `homeworlds_handout.pdf`.
- Tool-Ausgaben filtern (`| tail -12`, `| head`, `grep -n`), keine vollen
  Testläufe oder Session-Logs in den Kontext.
- Bestehendes Verhalten ist Vertrag: der manuelle Link-Flow bleibt ohne
  `SIGNAL_URL` im Link-/Blob-Format unverändert (keine neuen Felder,
  `createAnswer`/`acceptAnswer` unangetastet), kein Test der 177-Basis wandert.
  Additiv, aber invasiv: bestehende Pfade und Tests bleiben unverändert;
  Umbauten nur, wo der Plan sie nennt.
- Unklare Anforderung → `ask_user_question`, nicht raten.

Nützlich: Subagent `scout` für Recon (liefert eine Karte statt Dateiinhalt),
`reviewer` nach jeder invasiven Phase (S3, S5, S6). `/plan` nur für Recon, weil
es Schreibwerkzeuge abschaltet. Am Sessionende `/handoff` statt Compaction.

## Übersicht

| Session | Phase | Scope | Gate |
| --- | --- | --- | --- |
| S1 | Protokoll + Raumlogik | `signalling/protocol.js`, `worker/room-protocol.js` + Tests | Tests grün |
| S2 | Worker + DO | `worker/*` außer `room-protocol.js` | `wrangler dev` + Relay-Smoke |
| S3 | Trickle-Transport | `transport/ice-queue.js`, `transport/webrtc.js` | manueller Pfad unverändert |
| S4 | Signaling-Client | `transport/signalling.js` | Fake-WS-Tests |
| S5 | App-Integration | `app.js`, `app/ui.js`, `play.html`, `play.css`, `signal.config.js` | Browser-Smoke |
| S6 | Reconnect | `app.js`, `app/ui.js` (nur `4006`/`4004`/Host-fehlt), `worker/room.js` | Browser-Smoke (Reload-Races) |
| S7 | Doku + Deploy | `README.md`, `worker/wrangler.toml` | Abnahmeliste §15 |

Phasen laufen streng seriell. S5 und S6 bearbeiten beide `app.js` — S6 setzt
S5 voraus. S1–S7 halten jede bestandene Gate-Zeile in
`docs/signalling-smoke.md` fest; die Datei steht deshalb in jeder
Dateien-Liste.

---

## S1 — Protokoll und Raumlogik

**Lesen:** Plan §5, §8.2, §9.1, §11, §13 (Unit-Tests protocol/room-protocol).
**Dateien:** `signalling/protocol.js`, `signalling/protocol.test.js`,
`worker/room-protocol.js`, `worker/room-protocol.test.js`,
`docs/signalling-smoke.md`. Nichts anderes.

- `protocol.js`: `isValidRoomId` (Regex `^[A-Za-z0-9_-]{22,64}$` +
  Dekodier-Check „mind. 16 Byte"), `createRoomId` (16 Byte
  `crypto.getRandomValues` → base64url,
  immer exakt 22), `encodeSignal`/`decodeSignal`,
  `validateSignalMessage({role})`. Reine Funktionen, kein DOM, kein Netzwerk.
  Der Test prüft `=== 22` nur auf die `createRoomId`-Ausgabe.
- `room-protocol.js`: Rollen, max. 2 Peers, Ziel-Socket, Rate-Limit (60/10 s,
  `now`/Timestamp-Liste als Parameter), `room-expired`.
- Gleiche `clientId` ersetzt den Altsocket: `bye` + Close `4006` gehen an den
  **ersetzten alten** Socket, der neue joint normal, der markierte Altsocket
  sendet kein spätes `peer-left`. `4006` ist für den ersetzten Socket terminal
  — kein Reconnect (Plan §5/§11); der neu verbindende Duplikat-Socket joint
  normal. Das `peer-joined` an den Host trägt dabei `replaced:true`, beim
  frischen Join `replaced:false` (Plan §5/§8.2) — daran hängt die
  Offer-Entscheidung des Hosts.
- Tests decken die Liste aus Plan §13 ab.

**Gate:** `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` grün (`fail 0`,
`tests` ≥ 190 und `pass` ≥ 190, davon die 177 Alt-Tests unverändert) — die
Mindestzahl erzwingt mindestens 13 neue Tests; eine leere Suite fällt durch.
Zusätzlich die neuen Pfade einzeln: `node --test signalling/protocol.test.js
worker/room-protocol.test.js` — beide Dateien müssen ihre Tests melden
(fehlende Datei = rot). Keine neue Dependency.

## S2 — Worker und Durable Object

**Voraussetzung:** S1 — `worker/room-protocol.js` grün (Rollen,
Ersetzungsregel, Rate-Limit).
**Lesen:** Plan §4, §5 (64-KB-Limit, Fehlercodes 4002/4003), §8, §12, §13
(lokaler Worker-Test).
**Dateien:** `worker/package.json`, `worker/package-lock.json`,
`worker/wrangler.toml`, `worker/index.js`, `worker/room.js`,
`worker/relay-smoke.mjs`, `worker/README.md` (optional, kurz),
`docs/signalling-smoke.md`.

- `wrangler` nur in `worker/package.json` (`"type":"module"`, `private`).
- Route `GET /signal` + `GET /health`; Parameter- und Größenprüfung für
  `/signal`; Origin-Check **nur** für den `/signal`-Upgrade (`/health` bleibt
  offen, sonst scheitert der S7-Deploy-Check);
  `env.ROOMS.idFromName(roomId)`.
- DO: Hibernation, Tags `[clientId, role]`, `peer-joined`/`peer-left`,
  `room-full`/`4001`, ersetzte Sockets markieren (`peer-joined.replaced`),
  Rate-Limit prüfen (60/10 s, darüber `error` `4003` + Close `4003`, nicht
  terminal). Keine SDP-/Candidate-Logs.
- TTL aus `env.ROOM_TTL_SECONDS`, Default 7200 s,
  `ctx.storage.setAlarm(now + TTL)` beim ersten Join; `ctx.storage.getAlarm()`
  vorher prüfen. Eine geänderte TTL wirkt erst nach Neustart von
  `wrangler dev` und nur auf **neue** Räume (Alarm wird beim ersten Join
  gesetzt).
- Relay-Smoke in `worker/relay-smoke.mjs` mit zwei Node-Clients (Node 26 hat
  globales `WebSocket`, keine Dependency nötig): Ziel-URL kommt als argv
  (`node relay-smoke.mjs ws://localhost:8787/signal`); Offer/Answer/Candidates
  relayen; dritter Client → `4001`; gleiche `clientId` → `4006` und kein
  `peer-left`; ungültige Nachricht (kein JSON bzw. > 64 KB) → `4002` und
  danach erfolgreicher Rejoin; `offer` vom Gast → `4005`; 61. Nachricht in
  10 s → `4003`. Kein `*.test.js`/`*-test.mjs`-Name — `node --test` würde ihn
  einsammeln.
- Origin-Prüfung in drei Sub-Cases. Ein Node-Client schickt **keinen**
  `Origin`-Header (Plan §8.1); mit `"0"` würde jede Verbindung abgelehnt,
  Offer/Answer/Candidates und `4001`/`4003`/`4006` wären nie beobachtbar:
  a) Positiver Relay-Lauf (Offer/Answer/Candidates, `4001` dritter Client,
     `4006` gleiche `clientId`, `4002` ungültige Nachricht, `4005` falsche
     Rolle, `4003` 61. Nachricht in 10 s) gegen
     `cd worker && npx wrangler dev --var ALLOW_MISSING_ORIGIN:1`.
  b) Negativ-Probe „kein `Origin`“ einmal gegen normales
     `cd worker && npx wrangler dev` (ohne Flag) — Probe wie c), aber ohne
     `-H 'Origin: …'`; auf den `/signal`-Upgrade (nicht `/health`), sonst
     prüft sie nicht den geschützten Pfad. Erwartung: HTTP `403` /
     `origin not allowed`, **kein** Close `4000` (das wäre der Parameterfehler
     und kein Origin-Treffer).
  c) Negativ-Probe „fremder `Origin`“ einmal mit headerfähigem Client, mit
     **gültigen** Parametern (`room` = 22 Zeichen, `client` = 8+, hier
     `AAAAAAAAAAAAAAAAAAAAAA` / `client0001`), damit die Ablehnung nicht
     schon an der Room-ID scheitert:
     `curl --include -H 'Origin: https://evil.example'
     -H 'Upgrade: websocket' -H 'Connection: Upgrade'
     -H 'Sec-WebSocket-Version: 13'
     -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
     'http://localhost:8787/signal?room=AAAAAAAAAAAAAAAAAAAAAA&client=client0001&role=guest'`
     — Erwartung: HTTP `403` / `origin not allowed`, **kein** Close `4000`.
     Gegenprobe: derselbe Request mit `Origin: http://localhost:8000` muss den
     Upgrade erreichen (101 bzw. Close `4001`/`4006`), sonst ist der
     Parameter-Pfad kaputt und c) wäre vakuum-grün.
- Vor der Commit prüfen: `ALLOW_MISSING_ORIGIN` steht in
  `worker/wrangler.toml` auf `"0"`. `ALLOW_MISSING_ORIGIN=1` nur lokal/dev.
- `worker/node_modules/` und `worker/.wrangler/` müssen ignoriert sein —
  `node_modules` ist es heute schon (`.gitignore:2`); die
  `.wrangler/`-Zeile trägt S7 nach. In S2 nichts davon committen, keine
  `.gitignore`-Änderung in dieser Session.

**Gate:** `cd worker && npm install`, dann `cd worker && npx wrangler dev`
startet fehlerfrei; neue `node --test`-Dateien gibt es in S2 nicht
(`worker/index.js`/`worker/room.js` sind Glue, Plan §7) — Gate ist der
Relay-Smoke: `cd worker && node relay-smoke.mjs ws://localhost:8787/signal`
protokolliert das **Eintreffen** von Offer/Answer/Candidates (keine
SDP-Inhalte) und die sechs Fehlerfälle (`4001`, `4006` ohne `peer-left`,
`4002`, `4005`, `4003`, Origin-Check) als je eine Zeile in
`docs/signalling-smoke.md`.

## S3 — Trickle-Transport (invasiv)

**Voraussetzung:** nichts — nur die 177-Basis; die bestehenden Pfade in
`transport/webrtc.js` bleiben unverändert.
**Lesen:** Plan §6.4 (Sync-Regel, Renegotiation), §9.3, §13 (webrtc-Tests).
Vorher `scout` auf `transport/webrtc.js` für Ankerpunkte.
**Dateien:** `transport/ice-queue.js` + Test, `transport/webrtc.js` + Test,
`docs/signalling-smoke.md`.

- `trickle: false` als Default; der bestehende `createOffer`/`createAnswer`-
  Pfad bleibt unverändert (Tests aus 177-Basis dürfen nicht wandern).
- Bei `trickle: true`: nicht auf Gathering warten, `onCandidate` melden,
  `addIceCandidates(candidates, ufrag)` puffern bis Remote-Description, `[]`
  beendet; Batch mit altem `ufrag` wird verworfen.
- `transport/ice-queue.js` leert sich bei Renegotiation oder neuem PC;
  Candidates einer alten SDP-Generation dürfen nicht in die neue laufen
  (Plan §6.4, Testzeile §13).
- `requireRelay`-Report weiter mitschneiden und in `getDiagnostics().gathering`
  ablegen — die Relay-Warnung darf nicht verschwinden.
- `renegotiate()` auf der **bestehenden** PC, kein zweiter DataChannel,
  `answered = false`. `acceptRenegotiation(blob)` für den Gast.
- `createAnswer()` und der `acceptAnswer()`-Guard bleiben unangetastet; neue
  Pfade additiv daneben.

**Gate:** `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` grün, `tests` ≥ 198
und `pass` ≥ 198 (mindestens 8 neue Tests gegenüber S2; eine leere Suite fällt
durch), inkl. der Pfade aus §13 (u. a. „Queue leeren bei
Renegotiation/alte ufrag“ und „Batch mit altem `ufrag` verworfen“); zusätzlich
`node --test transport/ice-queue.test.js transport/webrtc.test.js` — beide
Pfade müssen ihre Tests melden; manueller
Link-Handshake im Browser unverändert (zwei Tabs, Copy-Paste) — positiver
Nachweis: Statuszeile „· direkt“ in beiden Tabs **und** ein Board-Zug kommt an;
beides als Zeile in `docs/signalling-smoke.md`.

## S4 — Signaling-Client

**Voraussetzung:** S1 — `signalling/protocol.js` (Envelope, Fehlercodes).
**Lesen:** Plan §6.4 (Backoff-Schema), §9.2, §5 (Fehlercodes), §13
(signalling-Tests).
**Dateien:** `transport/signalling.js`, `transport/signalling.test.js`,
`docs/signalling-smoke.md`.

- `createSignallingClient({url, roomId, clientId, role, onMessage, onStatus,
  onError})`; `connect`, `send`, `sendCandidates`, `close`, `isOpen`,
  `generation`, `beginRenegotiation`.
- Puffer vor `open` max. 32; Überlauf = Fehler + Puffer leeren (nie das Offer
  still verwerfen). Während `reconnecting` `offer`/`answer`/`candidate`
  verwerfen.
- `generation()` zählt jeden erfolgreichen `open` und jede lokal gestartete
  Renegotiation; `beginRenegotiation()` erhöht sie, bevor die App
  `renegotiate()`/`acceptRenegotiation()` aufruft (Plan §9.2).
- Terminale Codes `4000/4001/4004/4005/4006` beenden den Reconnect; `4002`
  und `4003` schließen den Socket, sind aber nicht terminal (Reconnect läuft
  weiter).
- `generation()` entwertet nur veraltete Offers; laufende Candidate-Batches
  filtert die `ufrag`-Generation der Ice-Queue (Plan §9.2/§9.3) — hier nicht
  neu bauen, nur nicht zweckentfremden.
- Backoff 1 s, 2 s, 4 s, 8 s, max. 15 s; nach 6 Versuchen Stop + Fallback
  (Plan §6.4).
- Kein JSON-`ping`-Typ in v1 — Plan §5 listet keinen, unbekannte Typen werden
  verworfen. Der optionale App-Ping alle 30 s (Plan §6.3) ist nicht
  Gate-relevant.
- Keine WebRTC-Logik, kein DOM. **Nicht** in `hub` einhängen.

**Gate:** `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` grün, `tests` ≥ 210
und `pass` ≥ 210 (mindestens 12 neue Tests gegenüber S3; eine leere Suite
fällt durch); zusätzlich `node --test transport/signalling.test.js` (fehlende
Datei = rot). Die Fake-WebSocket-Tests decken ab: Backoff-Schema (1/2/4/8 s),
Cap nach 6 Versuchen (Stop + Fallback), terminale Codes
`4000/4001/4004/4005/4006` ohne Retry, `4002` und `4003` nicht terminal
(Reconnect läuft weiter), `generation()` inkl. `beginRenegotiation()` und
ohne Candidate-Batch-Filter (der hängt am `ufrag`, Plan §9.3).

## S5 — App-Integration (invasiv)

**Voraussetzung:** S3 (`trickle`/`renegotiate`) + S4-Client + S2-Worker lokal
lauffähig.
**Lesen:** Plan §6.1, §6.2, §6.3, §6.5, §7, §8.1, §10. `scout` auf `app.js` für
`createGame`, `attachWebRtc`, `receiveRemote`, `baseUrl`, `clearInviteHash`,
`__hwDiagnostics`.
**Dateien:** `app.js`, `app/ui.js`, `play.html`, `play.css`, `signal.config.js`,
`docs/signalling-smoke.md`. Keine weiteren: `.mcp.json` führt beide
`chrome-devtools`-Server schon, und die `homeworlds-browser-smoke`-SKILL
beschreibt das Zwei-Kontext-Gate bereits — beide bleiben unverändert.

- `signal.config.js` mit leerem `SIGNAL_URL` als Default — gleicher Aufbau wie
  `turn.config.js` (Konfigdatei, kein Test); `SIGNAL_URL` bleibt aber leer.
  Zeilenform für den Reset: `export const SIGNAL_URL = '';` — genau so steht
  sie vor und nach dem Smoke da (§Befehle, zweite Reset-Bedingung).
- Host: `createGameViaSignal()` — Reihenfolge wie `createGame()`;
  `attachWebRtc()` nur beim Erstaufbau.
- Gast: `?room` in Tab-State, URL-Cleanup nur für `room` — unmittelbar nach
  der Übernahme und **vor** dem Join/WS-Connect; `joinViaSignal()`.
- Fallback: Fehlerzeile + „Manuellen Link verwenden“, manueller Link ohne
  Room-ID.
- Diagnose: `signalConnected`, `roomIdHash` (vorberechnet), `reconnectAttempts`,
  `lastSignalError`.
- UI-Zustände (§10.2), `reconnectViaSignal()` für Host-Reload derselben
  `gameId` (§10.4), kein Signaling, wenn unmittelbar vor dem WS-Connect mehr
  als der eigene Peer registriert ist (`peers.size() > 1`; `createPeerRegistry()`
  legt `self` in `peers` ab, `transport/peers.js:9`, §10.5); der
  BroadcastChannel-Pfad bleibt unverändert. Signalisierungs-Zuordnung
  (`peer-joined.clientId`/`replaced`) läuft über eine **separate** Map
  (Signalisierungs-Peer → `clientId`); `createPeerRegistry()` (Limit 2, `self`),
  `hello.by`/`PEER_ID` und `peers.size() > 1` bleiben unverändert — ein
  `clientId`-Key in der Registry würde den Gast als dritten Eintrag abweisen.
- `wireSignalledWebRtc()`; Signaling-Client nie an `hub.add()`.
- `app.js`/`app/ui.js`: DOM-Glue, kein neuer Test (Plan §7).

**Gate:** `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` grün (`fail 0`,
`tests`/`pass` ≥ 210 wie S4). Neue `node --test`-Dateien gibt es in S5 nicht (`app.js`/
`app/ui.js` sind DOM-Glue, Plan §7) — Gate ist der Browser-Smoke:
mit leerem `SIGNAL_URL` (manueller Flow unverändert) und mit lokalem Worker:
zwei **getrennte** Chrome-Kontexte verbinden ohne Copy-Paste. Methode: zwei
MCP-Server `chrome-devtools` und `chrome-devtools-2` (beide in `.mcp.json`,
beide `--isolated`), je ein Tab pro Server. Positiver Nachweis:
`__hwDiagnostics().signalConnected === true` in **beiden** Kontexten **und** im
`wrangler dev`-Log genau ein Upgrade pro Kontext (keine Reconnect-Duplikate).
Lokale URL ist
`ws://localhost:<port>/signal` — `wss://` nur beim Deploy; die Room-ID wird
nicht geloggt (Plan §8.1). Zwei Tabs im selben Kontext sind für dieses Gate
ungültig (BroadcastChannel-Pfad). Skill `homeworlds-browser-smoke`; Fälle als
Zeilen in `docs/signalling-smoke.md`, aus §15/§13: „Worker nicht erreichbar →
Fehlerzeile + manueller Fallback“, „Gast-Link, Host fehlt → Timeout +
Fallback“, „Diagnose kopieren → JSON ohne SDP/TURN, Room-ID nur als Hash“ und
„Zwei Tabs gleicher Kontext → BroadcastChannel verbindet ohne Worker (kein
WS)“.

## S6 — Reconnect (invasiv)

**Voraussetzung:** S5-Wiring + S3-`renegotiate()`.
**Lesen:** Plan §6.4, §6.3, §11, §13 (Browser-Smoke). `scout` auf `app.js`
(Peer-Registry, `syncedTransports`, Resume-Gate) und `worker/room.js`.
**Dateien:** `app.js`, `app/ui.js` (nur `4006`/`4004`/Host-fehlt-Zustände),
`worker/room.js`, `worker/room-protocol.js` (nur falls Regel fehlt),
`worker/wrangler.toml` (temporär: TTL auf 60 s, danach zurücksetzen),
`docs/signalling-smoke.md`, Tests.

- WS-only: gleicher Transport/PC, `renegotiate()`, **kein**
  `attachWebRtc()`/`teardownWebRtc()`, kein zweites `hello`/`sync`.
  Puffer-Cap und `generation()` inkl. `beginRenegotiation()` sind bereits in
  S4 erledigt und werden hier nur benutzt — nicht neu gebaut.
- PC `failed`/Reload: neuer PC + DataChannel, genau ein Merge-Sync.
- `hw.signal.v1.clientId` in `sessionStorage`; `hw.signal.v1.room` speichert
  beim Gast `{roomId, role, gameId}`, beim Host nur `{role, gameId}` (keine
  `roomId`, die lebt im Tab-State); alle terminalen Codes
  (`4000`/`4001`/`4004`/`4005`/`4006`) löschen den Room-State, `4002` und
  `4003` löschen nichts.
- `4006` terminal + Hinweis „in einem anderen Tab geöffnet“; Zustellung wie in
  S1 — `bye`/Close trifft den ersetzten Altsocket, der neue Socket joint
  normal, der Altsocket sendet kein spätes `peer-left`.
- `pagehide`: bestehenden Handler erweitern
  (`addEventListener('pagehide', flushSave)`): `bye` + Close, `flushSave`
  bleibt.
- Reconnect nach WS-Abbruch: `wrangler dev` stoppen (Ctrl-C) → WS zu → Status
  „wird wiederhergestellt“ → `wrangler dev` wieder starten → verbunden, kein
  doppelter Sync.
- DO: ersetzter Socket markiert, kein spätes `peer-left`.
- Reload-Race: `peer-joined.replaced === true` → alten Peer vor dem neuen
  Offer räumen. Zuordnung über eine **separate** Signalisierungs-Map (alter
  Signalisierungs-Peer → `clientId`); `createPeerRegistry()`, `hello.by` und
  `peers.size() > 1` bleiben unverändert (Plan §6.4/§10.5).
- „Raum abgelaufen“ nicht über 2 h Wartezeit: `ROOM_TTL_SECONDS` in
  `worker/wrangler.toml` temporär auf `"60"` setzen, `wrangler dev` **neu
  starten** (Env wird beim Start gelesen) und einen **neuen** Raum erzeugen —
  der Alarm wird nur beim ersten Join gesetzt, alte Räume behalten ihre TTL.
  Smoke fahren, wieder auf `"7200"` zurücksetzen — danach muss
  `git diff worker/wrangler.toml` leer sein.
- „Genau ein Sync“ ist mit den vorhandenen Logs nicht messbar (Plan §6.3 listet
  kein Zähler-Feld). Messung: in `onConnected()` **nach** dem Guard
  (`syncedTransports.has(transport)`-Rückkehr) temporär
  `console.debug('[Homeworlds signal] connect-sync', transport === webrtc)`
  einfügen — dort ist `transport` im Scope; `sendSync()` nimmt **kein**
  Argument, eine `transportId` gibt es nicht. Kriterium: genau eine
  `connect-sync`-Zeile pro neuem Transport nach einem Reload; nach einem
  WS-only-Reconnect keine solche Zeile. Die `sync`-Antwort auf `hello` in
  `receiveRemote()` zählt nicht. Log vor der Commit wieder entfernen.

**Gate:** Smoke-Fälle aus Plan §13 (Gast-Reload, Host-Reload inkl.
Gast-Sicht/Host-fehlt, Tab-Duplikat, Reconnect nach WS-Abbruch (Worker-Stop),
Raum abgelaufen mit kurzer TTL) als
Zeilen in `docs/signalling-smoke.md`; `npm test` bleibt `fail 0`,
`tests`/`pass` ≥ 210. Neue `node --test`-Dateien: keine — erweitert S6 eine
bestehende Datei (`worker/room-protocol.test.js`), wird sie einzeln gefahren
(`node --test worker/room-protocol.test.js`) und muss dort den bisherigen
Dateistand + mindestens 4 Tests melden; der Gesamtlauf bleibt bei
`tests`/`pass` ≥ 214. Genau eine `connect-sync`-Zeile pro neuem
Transport nach Reload, nach einem WS-only-Reconnect keine (Log wieder
entfernt).

## S7 — Doku und Deployment

**Voraussetzung:** S5 (Wiring) und S6 (Reconnect) grün; für den Deploy
`wrangler login` bzw. `CLOUDFLARE_API_TOKEN`.
**Lesen:** Plan §8.3, §11, §12, §15. **Dateien:** `README.md`,
`worker/wrangler.toml`, `worker/README.md` (optional, kurz),
`docs/signalling-smoke.md`, `AGENTS.md` (Testzahl),
`.pi/skills/homeworlds-conventions/SKILL.md` (Modulkarte +
Dependency-Ausnahme), `.gitignore` (`worker/.wrangler/`), Plan-Checkboxen.

- README: Aktivierung über `signal.config.js`, `wrangler dev`/`deploy`,
  `ALLOWED_ORIGINS`, Free-Tier, „100% lokal“ relativieren, Worker-Ausnahme zur
  Dependency-Regel.
- `AGENTS.md`: nur die Testzahl auf den neuen Stand (`npm test`).
- `.pi/skills/homeworlds-conventions/SKILL.md`: Modulkarte ergänzen. Sie führt
  `signalling/codec.js` schon; neu sind `signalling/protocol.js`,
  `transport/signalling.js` und `worker/`. Dazu die Dependency-Ausnahme
  (`worker/package.json`) als Ausnahme zur Root-Regel notieren;
  `signalling/codec.js` nicht doppelt eintragen.
- `.gitignore`: `worker/.wrangler/` (lokaler Wrangler-State) nachtragen.
- `wrangler deploy`, `GET /health`, `wrangler tail` zeigt nur Metadaten.
- `ALLOWED_ORIGINS` matcht den `Origin`-Header **exakt**, und ein Origin trägt
  keinen Pfad: eine Seite unter `https://<user>.github.io/homeworlds/play.html`
  sendet `https://<user>.github.io`. Ein Eintrag mit Pfad wird nie passen
  (Gegenprobe: `curl --http1.1` mit `Upgrade: websocket` und beiden Origins —
  `403` vs. `101`).
- TTL als `ROOM_TTL_SECONDS` in `worker/wrangler.toml`, Default 7200, plus
  Unit-Test `room-expired` — nicht als Session-Messung.
- Das Latenz-Ziel aus §15 („unter 3 Sekunden“) ist **nicht in der Session
  messbar**: im Handoff als offen markieren, nicht abhaken.
- Abnahmeliste §15 durchgehen und abhaken.

**Gate:** alle **lokal** belegbaren Punkte aus §15 belegt (Befehl oder Zeile in
`docs/signalling-smoke.md`); `wrangler tail` nur bei vorhandenem Deploy, sonst
als offen notieren. Das Latenz-Ziel bleibt offen und wird nicht abgehakt.
`npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` grün (`fail 0`),
Root-`package.json` ohne Dependencies.

---

## Befehle

```bash
npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'   # Gate: grün = fail 0 in der Ausgabe
python3 -m http.server 8000             # App: http://localhost:8000/play.html
cd worker && npm install                # S2/S5: wrangler + Deps
cd worker && npx wrangler dev           # Worker lokal
cd worker && node relay-smoke.mjs ws://localhost:8787/signal  # S2: Relay-Smoke gegen laufendes wrangler dev
cd worker && npx wrangler deploy        # S7
git add <Dateien der Phase> && git commit -m "feat(signal): phase N <kurz>"
```

Kein `git add -A` — nur die Briefing-Dateien der Phase committen. Für den
lokalen Smoke `SIGNAL_URL = 'ws://localhost:8787/signal'` in `signal.config.js`
temporär setzen, danach wieder auf die Deploy-Adresse zurücksetzen. Der Client
gibt `SIGNAL_URL` unverändert an `new WebSocket(...)` weiter (kein
Scheme-Umschreiben).

Seit dem Nachtrag 2026-11-27 (Plan §18) ist die **Deploy-Adresse committet**:
die Seite wird als reine Datei ausgeliefert, es gibt keinen Build, der sie
einsetzen könnte. Vor der Commit prüfen, **beide** Bedingungen müssen halten
(sonst rot, nicht committen):

```sh
grep -nE "^export const SIGNAL_URL = 'wss://homeworlds-signal\.jamowei\.workers\.dev/signal';$" signal.config.js
! grep -nE "'ws://localhost:8787/signal'" signal.config.js   # nur der Smoke-Wert, nie committet
! grep -nE "apiKey: '[^']+" turn.config.js                  # TURN-Key bleibt Worker-Secret
```

Die Deploy-Adresse muss exakt der Worker sein, dessen `ALLOWED_ORIGINS` die
Herkunft der Seite enthält — sonst `403` beim Upgrade. Für einen eigenen Deploy
(/Fork) gehören beide Stellen zusammen geändert.

## Offene Punkte vor S2/S7

- Cloudflare-Account und `workers.dev`-Subdomain vorhanden? **Ja**, Deploy läuft
  unter `homeworlds-signal.jamowei.workers.dev`.
- `ALLOWED_ORIGINS`: `http://localhost:8000`, `http://127.0.0.1:8000` und
  `https://jamowei.github.io` (ohne Pfad, siehe S7).
- `SIGNAL_URL`: die Deploy-Adresse ist seit dem Nachtrag 2026-11-27 committet
  (kein Build, Pages liefert die Datei direkt aus). Vor einem eigenen
  Deploy/Fork Adresse **und** `ALLOWED_ORIGINS` zusammen anpassen.
- Ohne Cloudflare-Account endet S7 nach der Doku — Deploy bleibt offen und
  wird nicht abgehakt.
