# Cloudflare-Signalisierung für Homeworlds — Umsetzungsplan

Status: **Entwurf zur Umsetzung**, noch kein Code.
Stand: 2026-11-26.

Ziel: Ein kleiner Cloudflare-Signalisierungsserver (Worker + Durable Object)
ermöglicht kurze Einladungslinks, Trickle ICE und automatischen Reconnect.
Der bestehende manuelle Link-Handshake bleibt vollständig als Fallback erhalten.
Die Spielbrett-Daten bleiben Peer-to-Peer; Cloudflare sieht nur Signaling.

## 1. Bestätigte Entscheidungen

| # | Entscheidung | Ergebnis |
| --- | --- | --- |
| 1 | Konfiguration | `signal.config.js` im Stil von `turn.config.js` |
| 2 | Manueller Link | bleibt als aufklappbarer Fallback im Einladungsfenster |
| 3 | Worker-Tooling | separates `worker/package.json` mit `wrangler` devDependency; Root-`package.json` bleibt ohne Dependencies |
| 4 | Raum-Auth | geheime Room-ID + max. 2 Peers; Tokens später |
| 5 | Raum-TTL | 2 Stunden per Alarm, danach Raum schließen |
| 6 | Domain | zuerst `workers.dev`, später optional eigene Subdomain |
| 7 | Reconnect | gleicher Transport + gleicher `RTCPeerConnection` via `renegotiate()`; neue Instanz nur bei `failed` |
| 8 | Reload | gleiche `clientId` ersetzt den Altsocket im DO, statt `room-full` |

## 2. Ausgangslage

Bereits vorhanden und bleibt funktional erhalten (Erweiterungen nur additiv, siehe §7):

- statische App ohne Build-Schritt
- `transport/webrtc.js` mit STUN/TURN, vollständigem ICE-Gathering und Diagnose
- manueller Einladungs-/Antwort-Link über `signalling/codec.js`
- `transport/broadcast.js` für gleiche Browser-Tabs
- `transport/hub.js` als Fan-in für mehrere Transporte
- Resume-Gate nach Reload
- TURN-Konfiguration bleibt wie besprochen (credential-scoped Key)

Nicht Teil dieses Plans:

- kein Spielserver
- keine Board-Daten über Cloudflare
- keine Änderung an TURN
- kein Account-/Login-System
- keine persistente Raum-Historie

## 3. Zielbild

### Ohne `SIGNAL_URL`

Alles läuft exakt wie heute:

1. „Neues Spiel erstellen“
2. Einladungslink mit SDP kopieren
3. Antwortlink zurückschicken
4. „Übernehmen“

### Mit `SIGNAL_URL`

1. Host erstellt Raum und kurzen Link `play.html?room=<roomId>`
2. Gast öffnet Link, gibt Namen ein, klickt „Einladung annehmen“
3. WebSocket verbindet beide, Offer/Answer/ICE laufen automatisch
4. DataChannel öffnet sich; bestehender `hello`/`sync`-Flow startet
5. Bei Verbindungsabbruch: WS-Reconnect; neues WebRTC-Offer nur, wenn die
   Peer-Connection `failed` ist (`renegotiate()` sonst auf der bestehenden PC)
6. Schlägt der Worker fehl: sichtbarer Fehler + „Manuellen Link verwenden“

Der manuelle Link wird nicht entfernt. Er ist der Ausfallpfad.

## 4. Architektur

```text
Browser A ──WebSocket──┐
                       ├── Worker /signal?room=... ──> Durable Object pro Raum
Browser B ──WebSocket──┘
        │
        └── WebRTC DataChannel (Board, P2P) ──> Browser B
```

- Ein Durable Object pro `roomId`.
- Max. zwei WebSocket-Clients pro Raum.
- Das DO leitet nur Signaling-Nachrichten weiter.
- Kein Storage für SDP, Candidates oder Board-Daten.
- WebSocket Hibernation API, damit idle Räume keine Duration kosten.
- Der Worker ist eine separate Deploy-Einheit; die statische App bleibt statisch.

## 5. Protokoll v1

### Verbindung

```text
wss://<worker-host>/signal?room=<roomId>&client=<clientId>&role=host|guest
```

- `roomId`: 128 Bit Zufall, base64url, `^[A-Za-z0-9_-]{16,64}$`
- `clientId`: pro Tab/Session, `^[A-Za-z0-9_-]{8,64}$`, für Reconnect-Zuordnung
- `role`: `host` oder `guest`

### Nachrichten

Alle Nachrichten sind JSON, maximal 64 KB.

| Typ | Richtung | Payload | Bedeutung |
| --- | --- | --- | --- |
| `welcome` | Server → Client | `{v:1, peerCount, role}` | WS ist bereit |
| `peer-joined` | Server → Host | `{peerCount:2}` | Gast ist verbunden |
| `peer-left` | Server → Client | `{role}` | anderer Socket ist weg |
| `offer` | Host → Gast | `{sdp, gameId}` | WebRTC-Angebot |
| `answer` | Gast → Host | `{sdp}` | WebRTC-Antwort |
| `candidate` | beide | `{candidate}` | ICE-Kandidat; `candidate: null` = Ende |
| `bye` | beide | `{}` | bewusstes Verlassen |
| `renegotiate` | Host → Gast | `{reason}` | neues Offer nach PC-Failure |
| `room-full` | Server → Client | `{code:4001}` | dritter Peer abgewiesen |
| `room-expired` | Server → Client | `{code:4004}` | 2-h-TTL abgelaufen |
| `error` | Server → Client | `{code, message}` | validierbarer Fehler |

### Regeln

- Host bietet immer an; Gast antwortet immer. Kein Glare.
- Das DO puffert keine Offer/Answer-Nachrichten.
- Der Host wartet auf `peer-joined`, bevor er das Offer erzeugt.
- Unbekannte Typen, falsche Rollen, zu große Nachrichten werden verworfen.
- `candidate: null` ist gültig und beendet die Kandidatensammlung.
- Keine Board-Nachrichten (`move`, `flip`, `sync`, `hello`) über den Worker.
- **Gleiche `clientId` ersetzt den Altsocket:** erst `bye` + Close `4005` an den
  alten Socket, dann `peerCount` prüfen. Ohne diese Regel blockiert ein Reload
  den Raum, weil der tote Socket erst mit Verzögerung verschwindet.
- **Rate-Limit pro Socket:** 20 Nachrichten in 10 s, Burst 10; darüber `4003`
  und Close. Die Zählung liegt in `worker/room-protocol.js` (reine Funktion).

### Fehlercodes

| Code | Bedeutung |
| --- | --- |
| `4000` | ungültige Room-ID / Parameter |
| `4001` | Raum voll |
| `4002` | Nachricht ungültig |
| `4003` | Rate-Limit |
| `4004` | Raum abgelaufen |
| `4005` | falsche Rolle / Protokollfehler |

## 6. Ablauf im Detail

### 6.1 Host: neues Spiel

1. Name prüfen (`missingName()` → `requireName()`)
2. `signal.config.js` prüfen:
   - URL leer → bisheriger manueller Flow
   - URL gesetzt → Signaling-Flow
3. `switchGame(newGameId(), { fresh: true })`, `setLocalRole('host')`,
   `setActive(true)` (Reihenfolge wie in `createGame`, `app.js:674`)
4. `createWebRtcTransport({ role: 'host', gameId, trickle: true, iceServers })`
   und **sofort** `attachWebRtc(transport)` — vor dem Offer, wie im heutigen
   Flow: `attachWebRtc` verdrahtet `hub`/`onStatus`, sonst gehen `waiting` und
   `connected` verloren (`app.js:645`)
5. `roomId` erzeugen, WS verbinden, auf `welcome` warten
6. Einladungsfenster zeigt kurzen Link `play.html?room=<roomId>`
7. Auf `peer-joined` warten
8. Offer erzeugen, sofort per WS senden
9. Answer und Candidates empfangen
10. `hello`/`sync` wie bisher; der Verbindungsstatus kommt aus `onConnected`,
    nicht aus einem eigenen `waitForConnection`-Aufruf

### 6.2 Gast: Einladung annehmen

1. `?room=<roomId>` erkennen
2. Name-Gate anzeigen (`showInviteGate`-Muster)
3. Auf „Einladung annehmen“:
   - WS verbinden
   - `welcome` abwarten
4. Offer empfangen — im **gleichen Blob-Format** wie der manuelle Link
   (`{v:1, role:'host', gameId, sdp}`), damit `createAnswer(offerBlob)` und
   `switchGame` unverändert bleiben
5. `switchGame(offerBlob.gameId)`, `setLocalRole('guest')`, `setActive(true)`
6. `createWebRtcTransport({ role: 'guest', gameId: offerBlob.gameId, trickle: true })`
   + `attachWebRtc` — ebenfalls vor `createAnswer`
7. Answer erzeugen, per WS senden
8. Candidates tauschen
9. `hello`/`sync` wie beim Host

### 6.3 Verbundene Phase

- WS bleibt offen, solange der Tab lebt.
- Optionaler App-Ping alle 30 s; zählt 20:1 auf Requests, ist aber vernachlässigbar.
- Board läuft ausschließlich über den DataChannel.
- Diagnose (`__hwDiagnostics`) bekommt Signaling-Felder:
  - `signalConnected`
  - `roomIdHash` (nie die volle ID)
  - `reconnectAttempts`
  - `lastSignalError`

### 6.4 Reconnect

```text
WS schließt
  → Status „Verbindung wird wiederhergestellt“
  → Backoff 1s, 2s, 4s, 8s, max. 15s
  → gleicher roomId, gleiche clientId (Altsocket wird ersetzt, §5)
  → welcome empfangen?
      ja  → PCs noch verbunden? fertig
      nein → Host: renegotiate(); Gast: auf Offer warten
```

- Solange beide Tabs offen sind, bleibt der Raum bestehen.
- Host-Reload → Raum ist weg; Resume-Gate erzeugt neuen Raum.
- Gast-Reload → Raum kann neu betreten werden, Host wird per `peer-left`
  informiert; Host wartet auf neuen Join.
- Nach erfolgreichem Reconnect sendet niemand ein zweites `hello`/`sync`.
- **Achtung, `syncedTransports` allein reicht nicht:** das Set enthält
  Transport-*Instanzen* (`app.js:252`, `add` in `:331`). `createOffer()` baut
  intern einen neuen `RTCPeerConnection` (`transport/webrtc.js:485`); eine neue
  Instanz steht nicht im Set und würde erneut `hello` + `sync` schicken.
  Deshalb gilt: Reconnect benutzt **denselben** Transport
  (`renegotiate()` auf bestehender PC). Ist eine neue Instanz unvermeidbar
  (PC `failed`), dann erst `teardownWebRtc()` (`app.js:520`) und
  `syncedTransports.delete`, oder den Schlüssel auf `peerId`/`gameId`
  umstellen statt auf die Instanz.
- `renegotiate()` ist Neuland in `webrtc.js` und braucht eigene Tests (§13).

### 6.5 Fallback

Folgende Fälle zeigen einen sichtbaren Fehler und den manuellen Pfad:

- `SIGNAL_URL` leer
- WS-Verbindung schlägt fehl (Timeout 5 s)
- Worker antwortet mit `room-full` oder `400x`
- Worker nach mehreren Reconnect-Versuchen nicht erreichbar

UI:

- Fehlerzeile im Gate/Einladungsfenster
- Button „Manuellen Link verwenden“
- Manueller Link erzeugt wie heute ein vollständiges Offer

## 7. Dateien und Verantwortlichkeiten

### Neue Dateien

| Pfad | Verantwortung | Test |
| --- | --- | --- |
| `signal.config.js` | `SIGNAL_URL`, Kommentar zur Aktivierung | — |
| `signalling/protocol.js` | reine Validierung/Encode/Decode der Signaling-Nachrichten, Room-ID-Prüfung | `signalling/protocol.test.js` |
| `transport/signalling.js` | WS-Client, Backoff, Ping, Callbacks, kein DOM | `transport/signalling.test.js` mit Fake-WebSocket |
| `transport/ice-queue.js` | Remote-Candidates puffern bis `setRemoteDescription` | `transport/ice-queue.test.js` |
| `worker/package.json` | `wrangler` als devDependency, `"type": "module"`, `"private": true` | — |
| `worker/wrangler.toml` | Worker, DO-Binding, SQLite-Migration, Env | — |
| `worker/index.js` | Route `/signal`, Origin-Check, Room-ID-Validierung, DO-Stub | — |
| `worker/room.js` | `SignalRoom` Durable Object, Hibernation, Relay, Limits | — |
| `worker/room-protocol.js` | reine Raumlogik: Rollen, max. 2, Ziel-Socket, Fehlercodes | `worker/room-protocol.test.js` |
| `docs/cloudflare-signalling-plan.md` | dieser Plan | — |

Hinweise:

- `worker/package.json` **muss** `"type": "module"` setzen. Root-`npm test` ist
  `node --test` und findet `worker/*.test.js` rekursiv; ohne `type`-Feld gilt
  für `worker/*.js` CommonJS und die `import`-Zeilen scheitern.
- `worker/node_modules/` gehört in `.gitignore` (dort steht heute nur
  `.playwright-mcp/`).
- `transport/ice-queue.js` bleibt ein eigenes Modul: reine Logik ohne DOM und
  ohne `RTCPeerConnection`, also ohne Browser testbar (gleiche Linie wie
  `signalling/codec.js`). Der Name meidet die Kollision mit der
  Outgoing-`queue` in `transport/webrtc.js`.

### Geänderte Dateien

| Pfad | Änderung |
| --- | --- |
| `transport/webrtc.js` | `trickle`-Option, `onCandidate`, `addIceCandidate`, Candidate-Queue-Anbindung |
| `transport/webrtc.test.js` | Tests für Trickle-Option und Queue-Verhalten |
| `app.js` | Signaling-Wiring, Fallback, Reconnect, Resume-Interaktion |
| `app/ui.js` | Kurzlink-Modus, Fallback-Knopf, neue Fehlerzeilen |
| `play.html` | Fallback-Bereich, Room-Link-Feld |
| `play.css` | Styles für den Signaling-Zustand |
| `README.md` | Aktivierung, Deploy, lokale Entwicklung, Free-Tier-Hinweise |

Root-`package.json` bleibt unverändert ohne Dependencies.

## 8. Worker und Durable Object

### 8.1 Worker

- Route: `GET /signal` mit `Upgrade: websocket`
- `GET /health` für Deployment-Check
- Parameter prüfen:
  - `room` gegen Regex
  - `role` ∈ `{host, guest}`
  - `client` nicht leer
- `Origin` gegen `env.ALLOWED_ORIGINS` prüfen
- DO: `env.ROOMS.idFromName(roomId)`
- Keine Inhalte von SDP/Candidates loggen

### 8.2 Durable Object

- `ctx.acceptWebSocket(server, [clientId, role])`
- Tags für Rolle und Client-ID
- `webSocketMessage`:
  - Größe prüfen
  - Typ prüfen
  - Rate-Limit prüfen
  - an den anderen Socket weiterleiten
- `webSocketClose` / `webSocketError`:
  - Socket entfernen
  - anderen über `peer-left` informieren
- Neuer Socket mit bekannter `clientId`: alten Socket per `bye` + Close `4005`
  ersetzen, **dann** `peerCount` prüfen
- `peer-joined` an Host senden, sobald Gast da ist
- max. 2 Sockets; dritter bekommt `room-full` und Close
- TTL: `setAlarm(now + 2 h)` nur beim **ersten** erfolgreichen Join; Reconnect
  verlängert nicht (`getAlarm()` vorher prüfen)
- Alarm feuert: `room-expired` (`4004`) an alle Sockets, dann Close
- kein `setInterval`, keine dauerhafte Speicherung außer dem Alarm-Zeitstempel

### 8.3 Beispielkonfiguration

```toml
name = "homeworlds-signal"
main = "index.js"
compatibility_date = "2026-11-26"

[durable_objects]
bindings = [{ name = "ROOMS", class_name = "SignalRoom" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["SignalRoom"]

[vars]
ALLOWED_ORIGINS = "http://localhost:8000,https://homeworlds.example"
```

Hinweis: Free-Plan kann nur SQLite-backed Durable Objects.

## 9. Client-Transport

### 9.1 `signalling/protocol.js`

Reine Funktionen, kein Netzwerk:

- `isValidRoomId(value)`
- `encodeSignal(message)` / `decodeSignal(text)`
- `validateSignalMessage(message, { role })`
- `createRoomId()`

### 9.2 `transport/signalling.js`

Ähnliche Form wie `transport/webrtc.js`:

```js
createSignallingClient({
  url,
  roomId,
  clientId,
  role,
  onMessage,
  onStatus,   // connecting | open | reconnecting | closed | failed
  onError,
});
```

Methoden:

- `connect()`
- `send(message)` — puffert bis `open`, aber begrenzt: max. 32 Nachrichten,
  älteste fallen raus. Während `reconnecting` werden `offer`/`answer`/
  `candidate` **verworfen**, weil sie zu einer PC-Generation gehören und nicht
  in die nächste laufen dürfen
- `close()`
- `isOpen()`
- `generation()` — zählt jeden erfolgreichen `open`, damit die App veraltete
  Offers/Candidates verwerfen kann

Verantwortung:

- WebSocket aufbauen
- JSON senden/empfangen
- Backoff und Reconnect
- Ping
- keine WebRTC-Logik

### 9.3 Trickle in `transport/webrtc.js`

- neue Option `trickle: false` als Default
- bei `trickle: true`:
  - `createOffer`/`createAnswer` warten nicht auf `waitForIceGathering`
  - `onicecandidate` ruft `onCandidate` auf
  - `addIceCandidate(candidate)` reiht ein, bis Remote-Description gesetzt ist
  - `null`-Candidate wird als Ende behandelt
  - **`requireRelay` bleibt, nur ohne Blockade:** den Gathering-Report weiter
    mitschneiden (`waitForIceGathering(pc, { requireRelay })` parallel starten,
    im Offer-Pfad nicht `await`en) und in `getDiagnostics().gathering` ablegen.
    Fehlt nach `relayGraceMs` ein Relay-Kandidat, loggt die App dieselbe
    Warnung wie heute (`logGathering`, `transport/webrtc.js:297`). Ohne das
    fällt die einzige sichtbare Warnung für symmetrisches NAT ohne TURN weg
  - neuer `renegotiate()`-Pfad: neues Offer auf dem **bestehenden**
    `RTCPeerConnection` (kein `new RTCPeerConnection`), damit Datachannel und
    `syncedTransports` gültig bleiben. Bei `pc.connectionState === 'failed'`
    ist `renegotiate()` nicht möglich → neue Instanz, dann greift §6.4
- bei `trickle: false`: bestehender Code unverändert
- Diagnose bleibt kompatibel (Feld `gathering` ist additiv)

## 10. App-Integration

### 10.1 Neue App-Funktionen

- `createGameViaSignal()`
- `joinViaSignal(roomId)`
- `reconnectViaSignal()`
- `wireSignalledWebRtc(transport, signal)`
- `useManualLinkFallback()`

### 10.2 UI-Zustände

| Zustand | Anzeige |
| --- | --- |
| Signaling wird aufgebaut | „Verbindung wird aufgebaut …“ + Spinner |
| Raum offen, wartet auf Gast | „Warte auf Gegner“ + kurzer Link |
| Gast verbunden, WebRTC läuft | „Verbindung wird hergestellt …“ |
| Verbunden | bestehender Status „Verbunden mit … · direkt/Relay“ |
| Reconnect | „Verbindung wird wiederhergestellt …“ |
| Fehler | Fehlerzeile + „Manuellen Link verwenden“ |

### 10.3 Einladungsfenster

Mit Signaling:

- Feld mit kurzem Link
- „Kopieren“
- Hinweis: „Der Link ist 2 Stunden gültig.“
- aufklappbar: „Manueller Link als Fallback“

Ohne Signaling:

- unverändert wie heute

### 10.4 Resume-Gate

- unverändert
- „Verbindung erneuern“ nutzt Signaling, wenn konfiguriert
- sonst manuellen Link
- „Ohne Gegner weiterarbeiten“ bleibt

### 10.5 BroadcastChannel

- unverändert
- Same-Browser-Tabs verbinden weiterhin ohne Worker
- Resume-Gate schließt sich automatisch, wenn BroadcastChannel verbindet

## 11. Sicherheit und Datenschutz

- Room-ID ist das Geheimnis; 128 Bit Zufall.
- Max. 2 Peers pro Raum.
- `Origin`-Allowlist.
- Nachrichtengröße und Typen streng validieren.
- Rate-Limit pro Socket.
- Keine Persistenz von SDP/Candidates.
- Keine Logs mit SDP, Candidates, TURN-Credentials oder Board-Daten.
- Cloudflare sieht beim Signaling IPs, SDP und Candidates; nicht die Spielzüge.
- Kein Schutz gegen jemanden, der den Link kennt. Das ist mehr als Denial:
  wer zuerst mit `role=host` joint, wird für den Gast der Offerer, sieht dessen
  Board-Nachrichten und kann falsche senden. Für Hobby akzeptiert; nächste
  Stufe wären einmalige Einladungs-Tokens (Host erzeugt Token, Gast löst ihn
  ein) statt der reinen Room-ID.
- `clientId` ist ebenfalls angreifbar: wer eine fremde `clientId` errät,
  verdrängt den echten Socket. Akzeptiert, weil `clientId` genauso geheim ist
  wie die Room-ID und nur Chaos im eigenen Raum erzeugt.
- Worker-Ausfall ist eingeplant; manueller Link bleibt.

## 12. Free-Tier und Kosten

Aktuelle Cloudflare-Free-Limits:

| Ressource | Free |
| --- | --- |
| Worker Requests | 100.000 / Tag |
| Worker CPU | 10 ms / Request |
| Durable Object Requests | 100.000 / Tag |
| Durable Object Duration | 13.000 GB-s / Tag |
| Durable Object Storage | 5 GB, SQLite-only |

Abrechnung:

- WebSocket-Upgrade = 1 Worker-Request + 1 DO-Request
- eingehende WS-Nachrichten = 20:1 Requests
- Alarme zählen als Requests
- ausgehende Nachrichten und Protokoll-Pings = kostenlos
- Free-Plan: Limitüberschreitung führt zu Fehlern, nicht zu Rechnungen

Grobe Rechnung pro Partie:

- 2 WS-Upgrades = 4 Requests (je 1 Worker + 1 DO)
- ~20 Signaling-Nachrichten = 1 Request
- 1 TTL-Alarm = 1 Request
- Summe: ~6 Requests pro Partie

Hibernation:

- verhindert Duration-Kosten für idle Räume
- deshalb kein `setInterval`
- Alarm nur für die 2-h-TTL

## 13. Testplan

### Unit-Tests (`node --test`)

- `signalling/protocol.test.js`
  - gültige/ungültige Room-IDs
  - unbekannte Typen
  - falsche Rollen
  - zu große Nachrichten
  - `candidate: null`
- `transport/ice-queue.test.js`
  - Candidate vor Remote-Description
  - Reihenfolge
  - Ende-Marker
  - doppelte Candidates
- `transport/signalling.test.js`
  - Fake-WebSocket
  - Queue vor `open`
  - Puffer-Cap (33. Nachricht verdrängt die älteste)
  - `offer`/`candidate` während `reconnecting` werden verworfen
  - `generation()` zählt pro `open`
  - Backoff
  - Close/Fehler
- `worker/room-protocol.test.js`
  - max. 2 Peers
  - Rollen
  - Ziel-Socket
  - Fehlercodes
  - gleiche `clientId` ersetzt Altsocket statt `room-full`
  - Rate-Limit: 21. Nachricht in 10 s → `4003`
  - `room-expired` schließt beide Sockets
- `transport/webrtc.test.js`
  - Trickle-Option ändert den manuellen Pfad nicht
  - Candidate-Callback wird verdrahtet
  - `trickle: true` blockiert nicht, liefert aber weiter einen
    `gathering`-Report (`requireRelay`-Warnung bleibt)
  - `renegotiate()` benutzt dieselbe PC-Instanz (kein zweiter Datachannel)

### Lokaler Worker-Test

- `wrangler dev`
- zwei Node-Clients mit globalem `WebSocket` (Node 26 vorhanden)
- Offer/Answer/Candidates relayen
- dritter Client bekommt `room-full`
- `Origin`-Check testen

### Browser-Smoke

| Fall | Erwartung |
| --- | --- |
| `SIGNAL_URL` leer | bisheriger manueller Flow |
| Signaling, zwei isolierte Chrome-Kontexte | kurzer Link, automatische Verbindung, Status „· direkt“ |
| Worker nicht erreichbar | Fehler sichtbar, manueller Fallback funktioniert |
| Gast-Reload | Resume-Gate, kein doppelter Handshake |
| Host-Reload | Resume-Gate, neuer Raum |
| Zwei Tabs gleicher Kontext | BroadcastChannel verbindet ohne Worker |
| Reconnect nach WS-Abbruch | Status „wird wiederhergestellt“, danach verbunden, kein doppelter Sync |
| Diagnose kopieren | JSON ohne SDP-/TURN-Credentials |

## 14. Umsetzungsphasen

### Phase 1 — Protokoll und reine Logik

- [ ] `signalling/protocol.js` + Tests
- [ ] `worker/room-protocol.js` + Tests (inkl. `clientId`-Ersetzung,
      Rate-Limit, `room-expired`)
- [ ] `npm test` grün

### Phase 2 — Worker und Durable Object

- [ ] `worker/package.json`
- [ ] `worker/wrangler.toml`
- [ ] `worker/index.js`
- [ ] `worker/room.js`
- [ ] lokaler Relay-Test mit zwei Node-Clients
- [ ] `wrangler dev` startet ohne Fehler

### Phase 3 — Trickle-Transport

- [ ] `transport/ice-queue.js` + Tests
- [ ] `transport/webrtc.js` um `trickle`, Gathering-Report ohne Blockade und
      `renegotiate()` erweitern
- [ ] manueller Link bleibt unverändert grün
- [ ] `npm test` grün

### Phase 4 — Signaling-Client

- [ ] `transport/signalling.js`
- [ ] Fake-WS-Tests
- [ ] Backoff/Ping
- [ ] `npm test` grün

### Phase 5 — App-Integration

- [ ] `signal.config.js`
- [ ] Kurzlink-Erzeugung
- [ ] Gast-Flow
- [ ] Fallback-Knopf
- [ ] UI-Zustände
- [ ] Browser-Smoke

### Phase 6 — Reconnect

- [ ] WS-Reconnect inkl. serverseitiger `clientId`-Ersetzung
- [ ] Host: `renegotiate()` auf bestehender PC; neue Instanz nur bei `failed`
- [ ] Puffer-Cap und `generation()` im Signalling-Client (keine alten Offers)
- [ ] Test: nach Reconnect genau ein `hello`/`sync`
- [ ] Browser-Smoke (WS-Abbruch über DevTools → Network → Offline erzwingen)

### Phase 7 — Doku und Deployment

- [ ] README-Abschnitt
- [ ] `wrangler deploy`
- [ ] `ALLOWED_ORIGINS` dokumentieren
- [ ] Free-Tier-Hinweise
- [ ] Abschluss-Smoke

## 15. Abnahmekriterien

- `npm test` grün; Root-`package.json` ohne neue Dependencies
- Ohne `SIGNAL_URL`: exakt bisheriger manueller Flow
- Mit Worker lokal: zwei isolierte Chrome-Kontexte verbinden ohne Copy-Paste
- Verbindung nach „Annehmen“ im LAN unter 3 Sekunden
- Worker aus: sichtbarer Fehler + funktionierender manueller Fallback
- Host-/Gast-Reload: Resume-Gate, kein doppelter Handshake
- Zwei Tabs gleicher Browser: BroadcastChannel weiterhin ohne WS
- Keine SDP-/TURN-Credentials in Worker-Logs
- `wrangler tail` zeigt nur Metadaten
- Dritter Peer wird abgewiesen; ein Reload desselben Clients kommt trotzdem
  rein (gleiche `clientId` ersetzt den Altsocket)
- Raum läuft 2 h nach dem ersten Join ab
- Nach WS-Reconnect genau ein `hello`/`sync` pro Partie
- Rate-Limit greift: 21. Signaling-Nachricht in 10 s → `4003`

## 16. Risiken

| Risiko | Umgang |
| --- | --- |
| Worker-Ausfall | manueller Link als Fallback |
| workers.dev blockiert | Fallback; später eigene Domain |
| Free-Limit überschritten | harte Fehler, kein Kostenrisiko; Monitoring |
| Missbrauch des Raums | max. 2 Peers, Rate-Limit, Origin-Check |
| Symmetrisches NAT | TURN bleibt zuständig; Signaling hilft nicht |
| Doppelter Sync nach Reconnect | gleicher Transport via `renegotiate()`; `syncedTransports` schützt nur Instanzen, nicht neue Verbindungen |
| Reload blockiert eigenen Raum | `clientId` ersetzt den Altsocket im DO |
| Rollen-Spoofing (Link-Inhaber joint als Host) | akzeptiert für Hobby; Einladungs-Token als nächste Stufe |
| Glare bei Reconnect | Host bietet an, Gast antwortet nur |
| Room-ID im Link geteilt | akzeptiert für Hobby; Tokens später |

## 17. Nicht Teil dieses Plans

- keine Änderung am TURN-Key
- keine Cloudflare-Proxy-Funktion für TURN
- kein Spielserver
- keine persistente Raum-Historie
- kein Login
- keine Änderung an Regeln oder Board-Logik
- kein Build-Schritt für die statische App
