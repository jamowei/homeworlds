# Cloudflare-Signalisierung für Homeworlds — Umsetzungsplan

Status: **Entwurf zur Umsetzung**, noch kein Code.
Stand: 2026-11-26. Revidiert: Session-Briefs in `docs/signalling-runbook.md`,
Zeilennummern durch Symbolnamen ersetzt, Reconnect-Widerspruch
(`attachWebRtc`) aufgelöst.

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
| 7 | Reconnect | WS-only: gleicher Transport + gleiche `RTCPeerConnection` via `renegotiate()`; bei `failed`/Reload: neuer PC + DataChannel, danach genau ein Merge-Sync |
| 8 | Reload | `clientId` in `sessionStorage`, ersetzt den Altsocket im DO; Close `4006` ist terminal (kein Reconnect-Loop) |
| 9 | Gast-Renegotiation | `acceptRenegotiation(blob)` auf der bestehenden PC; Host-`answered` wird zurückgesetzt |
| 10 | Room-Parameter | `?room` wird direkt nach der Übernahme in den Tab-State (vor dem Join) aus der URL entfernt und nur im Tab-State gehalten; manueller Fallback-Link enthält keine Room-ID |
| 11 | Rate-Limit | 60 Nachrichten / 10 s pro Socket; Candidate-Batches zählen als eine Nachricht |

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
5. Bei Verbindungsabbruch: WS-Reconnect. WS-only → bestehende PC via
   `renegotiate()`; PC `failed`/Reload → neuer PC + DataChannel, danach genau
   ein Merge-Sync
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

- `roomId`: 16 Byte Zufall (`crypto.getRandomValues(new Uint8Array(16))`),
  base64url ohne Padding → genau 22 Zeichen. Regex `^[A-Za-z0-9_-]{22,64}$`
  lässt längere IDs für spätere Formate zu; `createRoomId()` liefert immer 22,
  der Test prüft die Länge auf `=== 22` (nicht „min. 16 Byte“)
- `clientId`: pro Tab, in `sessionStorage`; `^[A-Za-z0-9_-]{8,64}$`, für
  Reconnect-Zuordnung. Ein Tab-Duplikat erbt die ID: Der neue Socket ersetzt
  den alten, der alte bekommt `4006` und darf **nicht** reconnecten
- `role`: `host` oder `guest`

### Nachrichten

Alle Nachrichten sind JSON, maximal 64 KB.

| Typ | Richtung | Payload | Bedeutung |
| --- | --- | --- | --- |
| `welcome` | Server → Client | `{v:1, peerCount, role}` | WS ist bereit |
| `peer-joined` | Server → Host | `{peerCount:2, clientId, replaced}` | Gast ist verbunden |
| `peer-left` | Server → Client | `{role, clientId}` | anderer Socket ist weg |
| `offer` | Host → Gast | `{blob}` | volles WebRTC-Angebot `{v,role,gameId,sdp}` |
| `answer` | Gast → Host | `{blob}` | volle WebRTC-Antwort `{v,role,gameId,sdp}` |
| `candidate` | beide | `{candidates:[…], ufrag}` | gebatchte ICE-Kandidaten + SDP-Generation; leeres Array = Ende |
| `bye` | beide | `{}` | bewusstes Verlassen |
| `room-full` | Server → Client | `{code:4001}` | dritter Peer abgewiesen |
| `room-expired` | Server → Client | `{code:4004}` | 2-h-TTL abgelaufen |
| `error` | Server → Client | `{code, message}` | validierbarer Fehler |

### Regeln

- Host bietet immer an; Gast antwortet immer. Kein Glare.
- Das DO puffert keine Offer/Answer-Nachrichten.
- Der Host wartet beim Erst-Offer auf `peer-joined`; nach einem Reconnect
  genügt `welcome` mit `peerCount:2` (§6.4).
- Genau eine Klassifikation: ein unbekannter `type` wird **verworfen, ohne
  Close**; jede andere ungültige Form oder Größe (kein JSON, fehlende
  Pflichtfelder, > 64 KB) ergibt `error` `4002` + Close `4002`; der Client darf
  danach reconnecten (nicht terminal). Falsche Rolle oder Protokollfehler:
  `error` `4005` + Close `4005` (terminal).
- `replaced:true` steht nur in `peer-joined`, wenn das DO dabei einen alten
  Socket derselben `clientId` markiert und geschlossen hat (Gast-Reload,
  Tab-Duplikat); bei einem frischen Join ohne Vorgänger ist es `false` (§8.2).
  Der Host entscheidet daran, ob er ein neues Offer schickt (§6.1 Schritt 11).
- `clientId` steht in `peer-joined`/`peer-left`, damit der Host den
  Signalisierungs-Peer zuordnen kann (separate Map, §6.4). Kein `clientId`-Key
  in `createPeerRegistry()` und keine Änderung an `hello.by`/`PEER_ID` (§10.5).
  `clientId` wird nie geloggt (§8.1).
- `offer`/`answer` tragen den **vollen** manuellen Blob (`{v, role, gameId, sdp}`).
  `createAnswer(blob)` und `acceptAnswer(blob)` bleiben dadurch unverändert.
- `candidates: []` ist gültig und beendet die Kandidatensammlung. Candidates
  werden gebatcht gesendet; ein Batch zählt als eine Nachricht.
- Jeder `candidate`-Batch trägt den `ufrag` seiner SDP-Generation. Der
  Empfänger verwirft Batches mit altem `ufrag` (§9.3); aus den ICE-a-lines
  allein ist der `ufrag` nicht ableitbar, deshalb steht er im Envelope.
- Keine Board-Nachrichten (`move`, `flip`, `sync`, `hello`) über den Worker.
  Signal-`bye` bleibt im Signalling-Client und wird nicht in den Hub gespeist;
  Board-`bye` läuft weiter über den DataChannel.
- **Gleiche `clientId` ersetzt den Altsocket:** erst `bye` + Close `4006` an den
  alten Socket, dann nur **offene** Sockets zählen. Der ersetzte Socket wird
  markiert; sein spätes `webSocketClose` darf kein `peer-left` senden. Ohne
  diese Regel blockiert ein Reload den Raum bzw. ein Tab-Duplikat erzeugt einen
  Reconnect-Pingpong.
- **Rate-Limit pro Socket:** 60 Nachrichten / 10 s; darüber `error` `4003` +
  Close `4003`, **nicht** terminal (Reconnect erlaubt, §6.4/§15).
  Ein Candidate-Batch zählt als eine Nachricht. Die Zählung liegt in
  `worker/room-protocol.js` (reine Funktion); sie bekommt `now` bzw. eine
  Timestamp-Liste als Parameter, damit sie ohne Timer testbar bleibt.

### Fehlercodes

| Code | Bedeutung |
| --- | --- |
| `4000` | ungültige Room-ID / Parameter; terminal |
| `4001` | Raum voll; terminal |
| `4002` | Nachricht ungültig/zu groß; nicht terminal (Reconnect erlaubt) |
| `4003` | Rate-Limit; nicht terminal (Reconnect erlaubt) |
| `4004` | Raum abgelaufen; terminal |
| `4005` | falsche Rolle / Protokollfehler; terminal |
| `4006` | Socket ersetzt (anderer Tab / Reload); terminal |

## 6. Ablauf im Detail

### 6.1 Host: neues Spiel

1. Name prüfen (`missingName()` → `requireName()`)
2. `signal.config.js` prüfen:
   - URL leer → bisheriger manueller Flow
   - URL gesetzt → Signaling-Flow
3. `switchGame(newGameId(), { fresh: true })`, `setLocalRole('host')`,
   `setActive(true)` (Reihenfolge wie in `createGame()`)
4. `createWebRtcTransport({ role: 'host', gameId, trickle: true, iceServers })`
   und **sofort** `attachWebRtc(transport)` — vor dem Offer, wie im heutigen
   Flow: `attachWebRtc()` verdrahtet `hub`/`onStatus`, sonst gehen `waiting`
   und `connected` verloren.
   **Nur beim Erstaufbau.** `attachWebRtc()` beginnt mit `teardownWebRtc()`
   (`hub.remove()`, `syncedTransports.delete()`) und darf im WS-only-Reconnect
   nicht erneut laufen (§6.4).
5. `roomId` erzeugen (128 Bit), `clientId` aus `sessionStorage` lesen oder
   erzeugen; WS verbinden, auf `welcome` warten
6. Einladungsfenster zeigt kurzen Link `play.html?room=<roomId>`
7. Auf `peer-joined` warten
8. Offer erzeugen, per WS als `{type:'offer', blob}` senden
9. Answer empfangen, `acceptAnswer(answer.blob)` aufrufen; Candidates als
   Batches an `addIceCandidates(...)` übergeben
10. `hello`/`sync` wie bisher; der Verbindungsstatus kommt aus `onConnected`,
    nicht aus einem eigenen `waitForConnection`-Aufruf
11. `peer-left` beendet **nicht** das Brett, solange der DataChannel offen ist.
    Erst bei Transport-`disconnected` den Peer aus der Registry räumen.
    `peer-joined` löst ein neues Offer aus, wenn der DataChannel **nicht**
    offen ist **oder** wenn `replaced === true` (der neue Join hat den alten
    Socket derselben `clientId` ersetzt, §8.2) — das ist der Gast-Reload, bei
    dem der alte DataChannel des Hosts noch offen aussehen kann. Ein
    `peer-joined` mit `replaced:false` bei offenem DataChannel löst kein Offer
    aus. Das Tab-Duplikat joint normal; der **ersetzte alte** Socket bekommt
    `4006` (terminal, §6.4) und startet weder Offer noch Reconnect.
    `replaced:true` bei noch offenem DataChannel heißt: nur `renegotiate()`
    auf der lebenden PC, **kein** `teardownWebRtc()`.

### 6.2 Gast: Einladung annehmen

1. `?room=<roomId>` erkennen, **sofort** in den Tab-State übernehmen und per
   `history.replaceState` nur `room` aus der URL entfernen — vor jedem Join
   bzw. WS-Connect (andere Query-Parameter wie `game` behalten; analog
   `clearInviteHash()`); Vorrang
   vor `?game`/Resume-Gate. Neuer Helfer dafür: `baseUrl()` setzt sich aus
   `location.origin + pathname + search` zusammen und würde `?room` mitnehmen,
   deshalb URL parsen und nur den Schlüssel `room` löschen — `baseUrl()`
   selbst nicht patchen (es trägt auch `?game`).
2. Name-Gate anzeigen (`showInviteGate`-Muster)
3. Auf „Einladung annehmen“:
   - `clientId` aus `sessionStorage`, WS verbinden
   - `welcome` abwarten
   - `peerCount < 2`: „Gastgeber ist nicht im Raum“ + Timeout (z. B. 8 s) und
     Fallback anbieten; nicht endlos warten
4. Offer als `offer.blob` empfangen — volles Blob-Format wie der manuelle Link
   (`{v:1, role:'host', gameId, sdp}`), damit `createAnswer(blob)` und
   `switchGame` unverändert bleiben
5. Vor dem neuen Handshake alten Peer/Transport räumen (`peers.remove(old)`,
   `teardownWebRtc()`), damit der Reload nicht in `reject` läuft
6. `switchGame(offerBlob.gameId)`, `setLocalRole('guest')`, `setActive(true)`
7. `createWebRtcTransport({ role: 'guest', gameId: offerBlob.gameId,
   trickle: true, iceServers: await getIceServers() })` + `attachWebRtc` —
   ebenfalls vor `createAnswer`
8. Answer als `{type:'answer', blob}` senden
9. Candidates als Batches tauschen; angekommene Candidates über die Queue
   einspeisen
10. `hello`/`sync` wie beim Host

### 6.3 Verbundene Phase

- WS bleibt offen, solange der Tab lebt.
- Optionaler App-Ping alle 30 s; zählt 20:1 auf Requests und weckt das DO, ist
  kostenmäßig klein. Während der Ping läuft, hibernatiert der Raum nicht; ohne
  Ping bleibt er passiv. Für den Free-Tier unkritisch.
- Board läuft ausschließlich über den DataChannel.
- Diagnose (`__hwDiagnostics`) bekommt Signaling-Felder:
  - `signalConnected`
  - `roomIdHash` (nie die volle ID; beim Connect vorberechnen, weil
    `__hwDiagnostics()` synchron ist)
  - `reconnectAttempts`
  - `lastSignalError`

### 6.4 Reconnect

Zwei Fälle trennen: **nur WS weg** (PC/DataChannel lebt) und **PC weg**
(`failed`, Reload, Tab-Duplikat).

```text
WS schließt
  → terminaler Code 4000/4001/4004/4005/4006? → kein Retry, Fehler + Fallback
    (4002 = Nachricht ungültig/zu groß und 4003 = Rate-Limit sind **nicht**
    terminal: der Client reconnectet und schickt erst dann wieder, wenn die
    Verbindung steht)
  → Status „Verbindung wird wiederhergestellt“
  → Backoff 1s, 2s, 4s, 8s, max. 15s; nach 6 Versuchen Stop + Fallback
  → gleicher roomId, gleiche clientId (sessionStorage; Altsocket wird ersetzt, §5)
  → welcome empfangen?
      ja  → DataChannel offen? → fertig, kein zweites hello/sync
          → PC/Channel tot? → Host: neuen PC + DataChannel, genau ein Merge-Sync
      nein → weiter Backoff, nach Cap Fallback
```

- `clientId` und (für Gäste) `roomId` liegen in `sessionStorage`; beides
  überlebt Reload. Tab-Duplikat erbt sie: Der DO ersetzt einen Socket, der alte
  bekommt `4006`. `4006` ist **terminal** — kein Auto-Reconnect, Hinweis „in
  einem anderen Tab geöffnet“. Sonst verdrängen sich zwei Tabs endlos. Bei
  **allen** terminalen Codes (`4000`/`4001`/`4004`/`4005`/`4006`) den
  gespeicherten Room-State löschen, damit kein Retry gegen einen toten Raum
  läuft; `4002` (zu groß/ungültig) und `4003` (Rate-Limit) sind nicht terminal
  und löschen nichts.
- Schlüssel (versioniert, damit ein Formatwechsel alte Tabs nicht bricht):
  `hw.signal.v1.clientId` (immer) und `hw.signal.v1.room`. Der Gast speichert
  dort `{roomId, role, gameId}`, der Host nur `{role, gameId}` — ohne
  `roomId`, damit ein Host-Reload keinen alten Link wiederbelebt (die
  `roomId` lebt dann nur im Tab-State). Beim terminalen Fehler wird nur
  `hw.signal.v1.room` gelöscht, `clientId` bleibt; `4002` löscht nichts.
- `pagehide`: den bestehenden Handler erweitern
  (`addEventListener('pagehide', flushSave)`): erst `bye` senden, dann Socket
  schließen, `flushSave` bleibt erhalten. Das ist ein sauberes
  `peer-left`, kein Reconnect-Fall; ohne das wartet der andere Peer auf den
  WS-Timeout.
- **WS-only-Reconnect ruft weder `attachWebRtc()` noch `teardownWebRtc()`.**
  `attachWebRtc()` beginnt mit `teardownWebRtc()`, das `hub.remove()` und
  `syncedTransports.delete()` ausführt — der Reconnect würde damit die lebende
  PC und den Sync-Marker zerstören. Renegotiation heißt: denselben Transport
  weiterbenutzen und nur den Signalisierungs-Socket neu verbinden.
- Der DO markiert den ersetzten Socket; dessen spätes `webSocketClose` darf
  kein `peer-left` senden. `getWebSockets()` kann den schließenden Socket noch
  führen → nur offene Sockets zählen.
- `peer-left` ist kein Board-Ende: Solange der DataChannel offen ist, bleibt
  das Brett verbunden. Peer-Registry erst bei Transport-`disconnected` räumen.
- Reload-Race: `peer-joined` kann vor dem DataChannel-Close des alten Gasts
  kommen. Vor dem neuen Offer `peers.remove(old)` + `teardownWebRtc()`; sonst
  antwortet der Host dem neuen Gast mit `reject` (`receiveRemote()`-Pfad).
  Zuordnung läuft über eine **separate Signalisierungs-Peer-Map** (alter
  Signalisierungs-Peer → `clientId`), nicht über `createPeerRegistry()`: die
  bestehende Registry ist auf `{self, limit: 2}` verdrahtet und enthält `self`
  in `peers` (`transport/peers.js`); ein `clientId`-Key dort würde beim Join
  des Gasts das Limit reißen und ihn abweisen. `createPeerRegistry()`,
  `hello.by`/`PEER_ID` und das Prädikat `peers.size() > 1` (§10.5) bleiben
  unverändert. Welcher Peer zu ersetzen ist, sagt `peer-joined.replaced` +
  `clientId` — nicht der DataChannel-Zustand.
- Host-Reload → alter Raum bleibt ohne Host bis zum TTL-Alarm; der Host erzeugt
  über das Resume-Gate einen neuen Raum (neue `roomId`) **für dieselbe
  `gameId`** (kein `fresh`, kein neues Spiel) und muss den neuen Link erneut
  teilen. Der Gast bleibt im Host-fehlt-Zustand: sein alter Peer/DataChannel
  ist tot, er bekommt per `peer-left`/Timeout die Meldung „Gastgeber ist nicht
  im Raum“ und nimmt den manuellen Link oder wartet auf den neuen Link (§6.5).
  Gast-Reload → gleicher Raum, gleiche `clientId`; der Rejoin läuft über
  „Verbindung erneuern“ im Resume-Gate. Der Host wird per `peer-left`
  informiert und wartet auf den neuen Join.
- **Sync-Regel:** Nur der WS-only-Reconnect unterdrückt `hello`/`sync`. Nach
  PC-`failed`, neuem PC oder Reload ist genau ein Merge-Sync gewollt
  (`mergeDocuments()` gleicht Offline-Divergenz aus).
  `syncedTransports` hält Transport-Instanzen, keine PCs; der Eintrag wird bei
  `disconnected` gelöscht (Transport-Status-Handler). Ein pauschales „nie
  zweiter Sync“ würde Offline-Züge verlieren.
- Nach erfolgreichem WS-only-Reconnect sendet niemand ein zweites
  `hello`/`sync`.
- `renegotiate()` nur auf lebender PC: kein neuer `RTCPeerConnection`, kein
  zweiter DataChannel, `answered` zurücksetzen (Guard in `acceptAnswer()`).
  Der Gast braucht `acceptRenegotiation(blob)` auf demselben PC;
  `createAnswer()` erzeugt heute einen neuen PC und ist dafür nicht geeignet —
  neuen Pfad additiv ergänzen, den `acceptAnswer()`-Guard nicht aufweichen.
- Bei PC `failed` oder Reload: `teardownWebRtc()` + `syncedTransports.delete`,
  neuen Transport/PC + DataChannel bauen. Die Signalnachricht `renegotiate`
  entfällt; das neue Offer genügt.
- Candidates gehören zu einer SDP-Generation: Bei Renegotiation Queue leeren
  (alte ufrag) und nur Batches des neuen Offers annehmen.
- `renegotiate()` ist Neuland in `webrtc.js` und braucht eigene Tests (§13).

### 6.5 Fallback

Folgende Fälle zeigen einen sichtbaren Fehler und den manuellen Pfad:

- WS-Verbindung schlägt fehl (Timeout 5 s)
- Worker antwortet mit `4000`/`4001`/`4004`/`4005`/`4006` (alle terminal,
  kein Retry). `4002` (ungültig/zu groß) und `4003` (Rate-Limit) sind **nicht**
  terminal und führen nicht in den Fallback: der Client baut die Verbindung
  neu auf
- Gastgeber fehlt im Raum (`welcome.peerCount < 2`, Timeout); das deckt auch
  den hostlosen alten Raum nach einem Host-Reload ab — der Gast nimmt den
  manuellen Link oder wartet auf den neuen Link des Hosts (§6.4)
- Worker nach 6 Reconnect-Versuchen nicht erreichbar
- ungültige/abgelaufene Room-ID im Link

Leeres `SIGNAL_URL` ist **kein** Fehler- und Fallback-Fall: es bedeutet den
normalen manuellen Modus ohne Signaling (keine Fehlerzeile, keine
Fallback-UI).

UI:

- Fehlerzeile im Gate/Einladungsfenster
- Button „Manuellen Link verwenden“
- Manueller Link erzeugt wie heute ein vollständiges Offer und enthält keine
  `room`-ID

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
| `worker/index.js` | Route `/signal`, Origin-Check, Room-ID-Validierung, DO-Stub; Route `/turn` (TURN-Credentials, Key als Secret) | `worker/index.test.js` |
| `worker/room.js` | `SignalRoom` Durable Object, Hibernation, Relay, Limits | — |
| `worker/room-protocol.js` | reine Raumlogik: Rollen, max. 2, Ziel-Socket, Fehlercodes | `worker/room-protocol.test.js` |
| `worker/relay-smoke.mjs` | Relay-Smoke gegen lokalen Worker, bewusst kein `*-test.mjs`-Name | — |
| `worker/package-lock.json` | aus `npm install` | — |
| `docs/cloudflare-signalling-plan.md` | dieser Plan | — |
| `docs/signalling-runbook.md` | Session-Briefs, Gates, Befehle für die Abarbeitung | — |
| `docs/signalling-smoke.md` | Gate-Evidenz: eine Zeile je bestandenem Gate | — |

Hinweise:

- `worker/package.json` setzt `"type": "module"` (empfohlen). Root-`npm test`
  ist `node --test` und findet `worker/*.test.js` rekursiv; Node 26 erkennt ESM
  auch ohne das Feld, warnt aber. Mit Feld bleibt die Ausgabe sauber.
- `worker/node_modules/` steht in `.gitignore` (dort stand bisher nur
  `.playwright-mcp/`). `node --test` findet `worker/*.test.js` und überspringt
  `node_modules` automatisch, die Root-Konvention „keine Dependencies“ bleibt
  damit testseitig unberührt. `worker/.wrangler/` (lokaler Wrangler-State)
  gehört ebenfalls ignoriert und nie committet; die `.gitignore`-Zeile selbst
  ist Sache von S7 (S2 ändert `.gitignore` nicht).
- `transport/ice-queue.js` bleibt ein eigenes Modul: reine Logik ohne DOM und
  ohne `RTCPeerConnection`, also ohne Browser testbar (gleiche Linie wie
  `signalling/codec.js`). Der Name meidet die Kollision mit der
  Outgoing-`queue` in `transport/webrtc.js`.
- `worker/index.js`/`worker/room.js` sind Glue ohne Unit-Test; die reine Logik
  liegt in `worker/room-protocol.js`. Integration über `wrangler dev` +
  Node-Clients (Ausnahme zur Test-Konvention dokumentieren).
- Die `wrangler`-DevDependency liegt nur in `worker/package.json`; das ist die
  bewusste Ausnahme zur Root-Konvention „keine Dependencies“. Im README
  festhalten.

### Geänderte Dateien

| Pfad | Änderung |
| --- | --- |
| `transport/webrtc.js` | `trickle`, `onCandidate`, `addIceCandidates`, `renegotiate()`, Gast-`acceptRenegotiation()`, Candidate-Generation |
| `transport/webrtc.test.js` | Tests für Trickle-Option, Renegotiation und Queue-Verhalten |
| `app.js` | Signaling-Wiring, `?room`-Cleanup, Peer-Registry-Race, Fallback, Reconnect, Resume-Interaktion |
| `app/ui.js` | Kurzlink-Modus, Fallback-Knopf, Host-fehlt/`4006`/`4004`-Zustände |
| `play.html` | Fallback-Bereich, Room-Link-Feld, Host-fehlt-Hinweis |
| `play.css` | Styles für den Signaling-Zustand |
| `README.md` | Aktivierung, Deploy, lokale Entwicklung, Free-Tier-Hinweise; „100% lokal“ relativieren |
| `worker/README.md` | optional, kurz: lokaler Worker-Start und Ausnahme zur Root-Dependency-Regel (S2/S7) |
| `AGENTS.md` | Testzahl nach den neuen Suiten (S7) |
| `.pi/skills/homeworlds-conventions/SKILL.md` | Modulkarte ergänzen — `signalling/codec.js` steht dort schon, neu sind nur `signalling/protocol.js`, `transport/signalling.js` und `worker/` — plus Ausnahme zur Root-Dependency-Regel (S7) |
| `.gitignore` | `worker/.wrangler/` ergänzen (S7); `worker/node_modules/` steht dort schon |

Root-`package.json` bleibt unverändert ohne Dependencies.

## 8. Worker und Durable Object

### 8.1 Worker

- Route: `GET /signal` mit `Upgrade: websocket`
- `GET /health` für Deployment-Check
- Parameter prüfen:
  - `room` gegen `^[A-Za-z0-9_-]{22,64}$`
  - `role` ∈ `{host, guest}`
  - `client` gegen `^[A-Za-z0-9_-]{8,64}$`
- `Origin` gegen `env.ALLOWED_ORIGINS` prüfen — **nur** für den
  `/signal`-Upgrade. `GET /health` bleibt ohne Origin-Check offen, sonst
  scheitert der Deploy-Check aus S7. Fehlt `Origin` (Node-Testclient), nur mit
  `env.ALLOW_MISSING_ORIGIN === '1'` akzeptieren — nur lokal/dev setzen.
  Ablehnung ist eine HTTP-Antwort `403` mit `origin not allowed`, **nicht**
  Close `4000`: `4000` heißt ungültige Room-ID/Parameter und darf bei der
  Origin-Probe nicht als scheinbarer Treffer durchgehen (§13).
- DO: `env.ROOMS.idFromName(roomId)`
- Keine Inhalte von SDP/Candidates, der vollen Room-ID oder der `clientId`
  loggen

### 8.2 Durable Object

- `ctx.acceptWebSocket(server, [clientId, role])`
- Tags für Rolle und Client-ID
- `webSocketMessage`:
  - Größe und Form prüfen: ungültig oder zu groß → `error` `4002` + Close
    `4002` (nicht terminal); unbekannte Typen werden **ohne** Close verworfen
    (eine Klassifikation, §5)
  - falsche Rolle / Protokollfehler → `error` `4005` + Close `4005`
    (terminal)
  - Rate-Limit prüfen
  - an den anderen Socket weiterleiten
- `webSocketClose` / `webSocketError`:
  - ersetzte Sockets ignorieren (kein `peer-left`)
  - offene Sockets entfernen
  - anderen über `peer-left` informieren
- Neuer Socket mit bekannter `clientId`: alten Socket markieren, `bye` + Close
  `4006` senden, **dann** nur offene Sockets zählen. Der markierte Socket darf
  beim späteren Close kein `peer-left` auslösen.
- `peer-joined` an Host senden, sobald Gast da ist — mit `replaced:true`,
  wenn dabei ein alter Socket derselben `clientId` markiert/geschlossen wurde
  (Gast-Reload, Tab-Duplikat), sonst `replaced:false` (frischer Join)
- max. 2 offene Sockets; dritter bekommt `room-full` + Close `4001`
- TTL: `ctx.storage.setAlarm(now + Number(env.ROOM_TTL_SECONDS ?? 7200) *
  1000)` nur beim **ersten** erfolgreichen Join (Default 7200 s = 2 h);
  Reconnect verlängert nicht (`ctx.storage.getAlarm()` vorher prüfen). Der
  Link ist damit ab Host-Join 2 h gültig; bei spätem Teilen entsprechend
  kürzer. Eine geänderte `ROOM_TTL_SECONDS` wirkt erst nach Neustart von
  `wrangler dev` und nur auf **neue** Räume.
- Alarm feuert: `room-expired` (`4004`) an alle Sockets, dann Close. Nur
  Signaling endet; ein bestehender DataChannel darf weiterlaufen.
- `webSocketClose` beantwortet den Close (`ws.close(code, reason)`) oder nutzt
  den Compat-Default (ab `2026-04-07`); ersetzte Sockets ausgenommen.
- `webSocketClose`/`webSocketError` deduplizieren: pro Socket höchstens ein
  `peer-left`.
- Hibernation: `clientId`/`role` als Tags; Rate-Limit-Zeitstempel sind
  In-Memory und starten nach Hibernation neu (akzeptiert, da ein spammender
  Socket das DO wach hält).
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
ALLOW_MISSING_ORIGIN = "0" # nur lokal/dev auf "1" setzen (Node-Testclients)
ROOM_TTL_SECONDS = "7200" # S6 setzt für den Smoke kurz 60
```

Hinweis: Free-Plan kann nur SQLite-backed Durable Objects.

## 9. Client-Transport

### 9.1 `signalling/protocol.js`

Reine Funktionen, kein Netzwerk:

- `isValidRoomId(value)` — `^[A-Za-z0-9_-]{22,64}$` plus Dekodier-Check
  „mindestens 16 Byte" (längere IDs sind erlaubt, also kein exakter
  128-Bit-Vergleich)
- `encodeSignal(message)` / `decodeSignal(text)`
- `validateSignalMessage(message, { role })` — Envelope, volle `blob`-Form,
  Candidate-Batches inkl. Pflicht-`ufrag`, keine Board-Typen
- `createRoomId()` — 16 Byte aus `crypto.getRandomValues`, base64url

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
- `send(message)` — puffert bis `open`, max. 32 Nachrichten. Bei Überlauf nicht
  die älteste verwerfen (sonst kann das Offer vor seinen Candidates rausfallen),
  sondern Fehler melden und Puffer leeren. Während `reconnecting` werden
  `offer`/`answer`/`candidate` **verworfen**, weil sie zu einer
  PC-Generation gehören und nicht in die nächste laufen dürfen
- `sendCandidates(candidates, ufrag)` — batcht Candidates (z. B. alle 50 ms oder bei
  `[]` sofort) zu einer `candidate`-Nachricht
- `close()`
- `isOpen()`
- `generation()` — zählt jeden erfolgreichen `open` **und** jede lokal
  gestartete Renegotiation. Sie entwertet **nur veraltete Offers** (eine
  Nachricht, die zu einer alten Generation gehört, wird verworfen); sie
  taugt **nicht** als Filter für laufende Candidate-Batches, weil jeder
  `open`/Reconnect mitzählt und damit auch frische Batches wegwerfen würde.
  Candidate-Batches hängen an der SDP-Generation (`ufrag`, §9.3). „Lokal
  gestartet“ heißt: die App ruft `beginRenegotiation()` auf, bevor sie
  `renegotiate()` (Host) bzw. `acceptRenegotiation(blob)` (Gast) ausführt; der
  Client erhöht dort die Generation, ohne auf den nächsten `open` zu warten
- `beginRenegotiation()` — erhöht die Generation genau einmal pro
  Renegotiation (Host und Gast), aufgerufen aus dem App-Wiring um
  `renegotiate()`/`acceptRenegotiation()`, nicht vom Transport selbst
- terminale Close-Codes `4000`/`4001`/`4004`/`4005`/`4006` beenden den
  Reconnect; `onStatus('failed')` mit `lastSignalError`

Verantwortung:

- WebSocket aufbauen
- JSON senden/empfangen
- Backoff und Reconnect
- Ping (optional/nicht in v1)
- keine WebRTC-Logik

### 9.3 Trickle in `transport/webrtc.js`

- neue Option `trickle: false` als Default
- bei `trickle: true`:
  - `createOffer`/`createAnswer` warten nicht auf `waitForIceGathering`
  - `onicecandidate` ruft `onCandidate` auf; die App batcht und sendet über
    `sendCandidates()`
  - `addIceCandidates(candidates, ufrag)` reiht ein, bis Remote-Description gesetzt
    ist; `[]` beendet die Sammlung
  - **`requireRelay` bleibt, nur ohne Blockade:** den Gathering-Report weiter
    mitschneiden (`waitForIceGathering(pc, { requireRelay })` parallel starten,
    im Offer-Pfad nicht `await`en) und in `getDiagnostics().gathering` ablegen.
    Fehlt nach `relayGraceMs` ein Relay-Kandidat, loggt die App dieselbe
    Warnung wie heute (`logGathering()`). Ohne das
    fällt die einzige sichtbare Warnung für symmetrisches NAT ohne TURN weg
  - neuer `renegotiate()`-Pfad: neues Offer auf dem **bestehenden**
    `RTCPeerConnection` (kein `new RTCPeerConnection`), `answered = false`
    setzen, keinen zweiten DataChannel anlegen. Bei `pc.connectionState ===
    'failed'` ist `renegotiate()` nicht möglich → neue Instanz + neuer
    DataChannel, dann greift §6.4
  - neuer `acceptRenegotiation(blob)`-Pfad für den Gast: `setRemoteDescription`
    + `createAnswer` auf demselben PC
- `transport/ice-queue.js` leert sich bei Renegotiation/neuer PC; Candidates
  einer alten SDP-Generation dürfen nicht in die neue laufen. Die Queue merkt
  sich den `ufrag` der aktuellen Remote-Description: ein Batch mit altem
  `ufrag` wird verworfen, ein Batch mit aktuellem `ufrag` angenommen. Diese
  `ufrag`/Queue-Generation filtert die Batches — **nicht** `generation()` aus
  §9.2 (die zählt auch `open` und würde frische Batches verwerfen).
- bei `trickle: false`: bestehender Code unverändert
- Diagnose bleibt kompatibel (Feld `gathering` ist additiv)

## 10. App-Integration

### 10.1 Neue App-Funktionen

- `createGameViaSignal()`
- `joinViaSignal(roomId)`
- `reconnectViaSignal()` — Host: neuer Raum für dieselbe `gameId`, kein
  `switchGame(..., { fresh: true })`
- `acceptRenegotiation(blob)` (Gast)
- `wireSignalledWebRtc(transport, signal)`
- `clearRoomParam()` / `storeSignalSession()` / `readSignalSession()`
- `useManualLinkFallback()`

### 10.2 UI-Zustände

| Zustand | Anzeige |
| --- | --- |
| Signaling wird aufgebaut | „Verbindung wird aufgebaut …“ + Spinner |
| Raum offen, wartet auf Gast | „Warte auf Gegner“ + kurzer Link |
| Gast verbunden, WebRTC läuft | „Verbindung wird hergestellt …“ |
| Verbunden | bestehender Status „Verbunden mit … · direkt/Relay“ |
| Reconnect | „Verbindung wird wiederhergestellt …“ |
| Host fehlt | „Gastgeber ist nicht im Raum“ + Timeout/Fallback |
| Socket ersetzt | „In einem anderen Tab geöffnet“ (kein Reconnect) |
| Raum abgelaufen | „Einladung abgelaufen“ + manueller Link |
| Fehler | Fehlerzeile + „Manuellen Link verwenden“ |

### 10.3 Einladungsfenster

Mit Signaling:

- Feld mit kurzem Link
- „Kopieren“
- Hinweis: „Der Link ist 2 Stunden gültig.“
- `room`-Parameter **unmittelbar nach der Übernahme in den Tab-State und vor
  dem Join** entfernen, andere Query-Parameter behalten; Fallback-Link ohne
  `room` erzeugen (URL-Helfer aus §6.2; `baseUrl()` enthält
  `location.search` und gäbe `?room` sonst weiter)
- aufklappbar: „Manueller Link als Fallback“

Ohne Signaling:

- unverändert wie heute

### 10.4 Resume-Gate

- Reihenfolge: `?room` (Gast) → `?game`/Resume-Gate; Room-Parameter gewinnt
- „Verbindung erneuern“ nutzt Signaling, wenn konfiguriert: Gast mit
  gespeicherter `roomId` tritt demselben Raum bei, Host erzeugt einen neuen
  Raum für dieselbe `gameId`
- sonst manuellen Link
- „Ohne Gegner weiterarbeiten“ bleibt

### 10.5 BroadcastChannel

- unverändert
- Same-Browser-Tabs verbinden weiterhin ohne Worker; erkennt die App vor dem
  WS-Connect bereits einen BC-Peer, wird kein Signaling gestartet
- `createPeerRegistry({ self, limit: 2 })` bleibt **unverändert**: kein
  `clientId`-Key, kein zusätzlicher Slot, `hello.by`/`PEER_ID` unberührt. Die
  Signalisierungs-Zuordnung (alter Signalisierungs-Peer → `clientId`, §6.4)
  lebt in einer eigenen Map daneben; würde der Host die bestehende Registry
  auf `clientId` schlüsseln, wäre der Gast der dritte Eintrag und würde
  abgewiesen
- Der BC meldet `available` synchron, lange bevor ein Peer registriert ist.
  Der Check lautet deshalb `peers.size() > 1` (die Registry enthält `self`:
  `createPeerRegistry()` fügt ihn in `peers` ein, `transport/peers.js:9`)
  unmittelbar vor dem WS-Connect, nicht „BC
  verfügbar“. Das Rest-Race (Tab joint vor dem `hello`) ist akzeptiert und
  endet in der `4006`-Meldung.
- Resume-Gate schließt sich automatisch, wenn BroadcastChannel verbindet

## 11. Sicherheit und Datenschutz

- Room-ID ist das Geheimnis; 128 Bit Zufall.
- Max. 2 Peers pro Raum.
- `Origin`-Allowlist.
- Nachrichtengröße und Typen streng validieren.
- Rate-Limit pro Socket.
- Keine Persistenz von SDP/Candidates.
- Keine Logs mit SDP, Candidates, TURN-Credentials oder Board-Daten.
  `clientId` wird ebenfalls nie geloggt (nur Tags/Registry).
- Cloudflare sieht beim Signaling IPs, SDP und Candidates; nicht die Spielzüge.
- Kein Schutz gegen jemanden, der den Link kennt. Das ist mehr als Denial:
  wer zuerst mit `role=host` joint, wird für den Gast der Offerer, sieht dessen
  Board-Nachrichten und kann falsche senden. Für Hobby akzeptiert; nächste
  Stufe wären einmalige Einladungs-Tokens (Host erzeugt Token, Gast löst ihn
  ein) statt der reinen Room-ID.
- `clientId` ist ebenfalls angreifbar: wer eine fremde `clientId` errät,
  verdrängt den echten Socket. Akzeptiert, weil `clientId` genauso geheim ist
  wie die Room-ID und nur Chaos im eigenen Raum erzeugt. Tab-Duplikat erbt die
  ID; `4006` ist terminal, damit kein Reconnect-Pingpong entsteht.
- Room-ID nie an manuelle Fallback-Links oder Logs weiterreichen; Diagnose nur
  als vorab berechneter Hash.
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
- ~10–20 Signaling-Nachrichten (inkl. Candidate-Batches) = 1 Request
- 1 TTL-Alarm = 1 Request
- Summe: ~6 Requests pro Partie; App-Pings kommen anteilig dazu
  (2 Peers × 2/min = 4/min → 1 Request / 5 min)

Hibernation:

- verhindert Duration-Kosten für idle Räume
- deshalb kein `setInterval`
- App-Ping weckt das DO; Hibernation pausiert währenddessen (klein, aber kein
  „gratis“)
- Alarm nur für die 2-h-TTL

## 13. Testplan

### Unit-Tests (`node --test`)

- `signalling/protocol.test.js`
  - gültige/ungültige Room-IDs
  - unbekannte Typen
  - falsche Rollen
  - zu große Nachrichten
  - Envelope: `offer`/`answer` nur mit vollem `blob`
  - Candidate-Batches inkl. leerem Array und Pflicht-`ufrag` (fehlt er →
    ungültig)
- `transport/ice-queue.test.js`
  - Candidate vor Remote-Description
  - Reihenfolge
  - Ende-Marker (`[]`)
  - doppelte Candidates
  - Queue leeren bei Renegotiation/alte ufrag
  - Batch mit altem `ufrag` wird verworfen, Batch mit aktuellem `ufrag`
    angenommen (Batch-Filter hängt an der `ufrag`-Generation, nicht an
    `generation()`)
- `transport/signalling.test.js`
  - Fake-WebSocket
  - Queue vor `open`
  - Puffer-Cap (33. Nachricht → Fehler, kein stilles Verwerfen des Offers)
  - `offer`/`candidate` während `reconnecting` werden verworfen
  - `generation()` zählt pro `open` und pro `beginRenegotiation()`; sie
    entwertet nur Offers (kein Candidate-Batch-Filter)
  - Backoff
  - Close/Fehler; terminale Codes `4000/4001/4004/4005/4006` ohne Retry;
    `4002` und `4003` schließen, sind aber nicht terminal (Reconnect läuft
    weiter)
- `worker/room-protocol.test.js`
  - max. 2 Peers
  - Rollen
  - Ziel-Socket
  - Fehlercodes
  - gleiche `clientId` ersetzt Altsocket statt `room-full`; `4006`, kein
    falsches `peer-left`; `peer-joined.replaced` ist `true` beim Ersatz,
    `false` beim frischen Join
  - Rate-Limit: 61. Nachricht in 10 s → `4003` (nicht terminal);
    Candidate-Batch = 1
  - `room-expired` schließt beide Sockets
- `transport/webrtc.test.js`
  - Trickle-Option ändert den manuellen Pfad nicht
  - Candidate-Callback wird verdrahtet
  - `trickle: true` blockiert nicht, liefert aber weiter einen
    `gathering`-Report (`requireRelay`-Warnung bleibt)
  - `renegotiate()` benutzt dieselbe PC-Instanz und keinen zweiten DataChannel
    (nur WS-only; Reload/`failed`: neuer PC + Channel erlaubt)
  - Gast: `acceptRenegotiation()` auf der bestehenden PC; `answered` wird
    zurückgesetzt (`acceptAnswer()`-Guard bleibt unangetastet)

### Lokaler Worker-Test

- `wrangler dev`
- zwei Node-Clients mit globalem `WebSocket` (Node 26 vorhanden)
- Offer/Answer/Candidates relayen
- dritter Client bekommt `room-full`
- gleiche `clientId` → `4006`, kein `peer-left` an den neuen Socket;
  `peer-joined` an den Host trägt `replaced:true`, beim ersten Join `false`
- ungültige Nachricht (kein JSON bzw. > 64 KB) → `error` `4002` + Close
  `4002`; danach verbindet derselbe `clientId` erneut auf denselben Raum
- falsche Rolle (`offer` vom Gast) → `error` `4005` + Close `4005` (terminal)
- unbekannter `type` → keine Antwort, kein Close; danach relayt ein gültiges
  `offer` weiter (Abgrenzung zu `4002`)
- `Origin`-Check: erlaubt/abgelehnt; Ablehnung ist HTTP `403` mit
  `origin not allowed` (nicht Close `4000`); fehlender Header nur mit
  `ALLOW_MISSING_ORIGIN=1`; `GET /health` antwortet ohne `Origin` mit `200`

### Browser-Smoke

| Fall | Erwartung |
| --- | --- |
| `SIGNAL_URL` leer | bisheriger manueller Flow, keine Fehlerzeile und keine Fallback-UI |
| Signaling, zwei isolierte Chrome-Kontexte | kurzer Link, automatische Verbindung, Status „· direkt“ |
| Worker nicht erreichbar | Fehler sichtbar, manueller Fallback funktioniert |
| Gast-Reload | Rejoin im gleichen Raum, genau ein Merge-Sync, kein `reject` |
| Host-Reload | Resume-Gate, neuer Raum; alter Raum bis TTL ohne Host |
| Host-Reload (Gast-Sicht) | Gast im Host-fehlt-Zustand: Timeout + manueller Fallback bzw. neuer Link des Hosts |
| Gast-Link, Host fehlt | „Gastgeber ist nicht im Raum“, Timeout + Fallback |
| Tab-Duplikat | `4006` sichtbar, kein Reconnect-Pingpong |
| Raum abgelaufen | terminaler Fehler, manueller Link |
| `?room` nach Übernahme | URL ohne `room` schon vor dem Join, Fallback-Link ohne Room-ID |
| Zwei Tabs gleicher Kontext | BroadcastChannel verbindet ohne Worker |
| Reconnect nach WS-Abbruch | Status „wird wiederhergestellt“, danach verbunden, kein doppelter Sync (WS-only) |
| PC `failed`/Reload | neuer PC + DataChannel, genau ein Merge-Sync |
| Diagnose kopieren | JSON ohne SDP-/TURN-Credentials, Room-ID nur als Hash |
| Worker-Logs | lokale `wrangler dev`-Ausgabe: erst **positiver** Marker (mindestens eine `GET /signal`-Zeile im Log, sonst ist der Grep leer und beweist nichts), dann `grep -E 'sdp\|ice-ufrag\|clientId'` ohne Treffer — keine SDP-/Candidate-Inhalte, keine TURN-Credentials, keine `clientId` |
| `wrangler tail` | nur Metadaten (Pfad, Status, Close-Code), keine Payloads |

## 14. Umsetzungsphasen

### Phase 1 — Protokoll und reine Logik

- [ ] `signalling/protocol.js` + Tests (Envelope, Candidate-Batches, Room-ID
      mit 22 Zeichen)
- [ ] `worker/room-protocol.js` + Tests (inkl. `clientId`-Ersetzung, `4006`,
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
- [ ] `transport/webrtc.js` um `trickle`, Gathering-Report ohne Blockade,
      `renegotiate()` und Gast-`acceptRenegotiation()` erweitern
- [ ] manueller Link bleibt unverändert grün
- [ ] `npm test` grün

### Phase 4 — Signaling-Client

- [ ] `transport/signalling.js`
- [ ] Fake-WS-Tests
- [ ] Puffer-Cap (33. Nachricht → Fehler) und `generation()` inkl.
      Renegotiation (`beginRenegotiation()` zählt mit)
- [ ] Backoff/Ping (Ping optional/nicht in v1)
- [ ] `npm test` grün

### Phase 5 — App-Integration

- [ ] `signal.config.js`
- [ ] Kurzlink-Erzeugung
- [ ] Gast-Flow
- [ ] `?room`-Consume/URL-Cleanup + Host-fehlt-Zustand
- [ ] Fallback-Knopf
- [ ] UI-Zustände
- [ ] Browser-Smoke

### Phase 6 — Reconnect

- [x] WS-only-Reconnect: gleicher Transport/PC, kein zweites `hello`/`sync`
- [x] PC `failed`/Reload: neuer PC + DataChannel, genau ein Merge-Sync
- [x] `clientId` in `sessionStorage`, Room-State Gast `{roomId, role, gameId}`
      / Host `{role, gameId}` (keine `roomId`); `4006` terminal
- [x] DO: ersetzten Socket markieren, falsches `peer-left` unterdrücken
- [x] Peer-Registry-Race beim Reload (alten Peer vor neuem Offer räumen,
      separate Signalisierungs-Map statt `clientId`-Key in
      `createPeerRegistry()`)
- [x] Test: Reload-Race, Tab-Duplikat, terminale Codes
- [x] Browser-Smoke (DevTools → Network → Offline, oder `wrangler dev` stoppen — gleichwertig, Tab duplizieren)

### Phase 7 — Doku und Deployment

- [x] README-Abschnitt inkl. „100% lokal“ relativieren und Worker-Ausnahme
- [x] `wrangler deploy` (`https://homeworlds-signal.<subdomain>.workers.dev`,
      `GET /health` → `{"ok":true,...}`; Nachweis in
      `docs/signalling-smoke.md` S7)
- [x] `ALLOWED_ORIGINS` dokumentieren
- [x] Free-Tier-Hinweise
- [x] Abschluss-Smoke (zwei isolierte Kontexte ohne Copy-Paste gegen den Deploy,
      Board-Sync, Gast-Reload, Fallback bei totem Worker, manueller Flow,
      `wrangler tail` nur Metadaten; offen bleibt nur das Latenzziel aus §15
      „unter 3 Sekunden“)

Nachtrag 2026-11-27 — `SIGNAL_URL` ist jetzt committet: die Seite wird als
reine Datei ausgeliefert (Pages, kein Build), also ist die Deploy-Adresse
`wss://homeworlds-signal.jamowei.workers.dev/signal` in `signal.config.js`
eingetragen und Kurzlinks sind der Default. `SIGNAL_URL = ''` bleibt der
manuelle Modus und damit der Testfall für die Abnahmeliste §15. Der TURN-Key
liegt als Worker-Secret `TURN_API_KEY`, die Route `GET /turn` hinter demselben
Origin-Check wie `/signal` (siehe `worker/README.md`).

## 15. Abnahmekriterien

- `npm test` grün; Root-`package.json` ohne neue Dependencies
- Ohne `SIGNAL_URL` (Zeile leeren): exakt bisheriger manueller Flow
- Mit Worker lokal: zwei isolierte Chrome-Kontexte verbinden ohne Copy-Paste
- Verbindung nach „Annehmen“ im LAN unter 3 Sekunden (nur im Deploy-/LAN-Lauf
  messbar, kein Session-Gate)
- Worker aus: sichtbarer Fehler + funktionierender manueller Fallback
- Host-Reload: Resume-Gate, neuer Raum; Gast-Reload: gleicher Raum, genau ein
  Merge-Sync, kein `reject`
- Zwei Tabs gleicher Browser: BroadcastChannel weiterhin ohne WS
- Keine SDP-/TURN-Credentials in Worker-Logs
- `wrangler tail` zeigt nur Metadaten
- Dritter Peer wird abgewiesen; ein Reload desselben Clients kommt trotzdem
  rein (gleiche `clientId` ersetzt den Altsocket, `4006`)
- Tab-Duplikat: `4006` sichtbar, kein Reconnect-Pingpong
- Gast-Link ohne Host: Timeout + Fallback
- `?room` direkt nach der Übernahme in den Tab-State (vor dem Join) nicht mehr
  in der URL; manueller Link ohne Room-ID
- terminale Codes `4000`/`4001`/`4004`/`4005`/`4006` beenden den Reconnect
  und löschen den Room-State; `4002` und `4003` nicht
- Raum läuft 2 h nach dem ersten Join ab
- WS-only-Reconnect: kein zweites `hello`/`sync`
- PC `failed`/Reload: genau ein Merge-Sync, danach keine Duplikate
- Rate-Limit greift: 61. Signaling-Nachricht in 10 s → `4003`

## 16. Risiken

| Risiko | Umgang |
| --- | --- |
| Worker-Ausfall | manueller Link als Fallback |
| workers.dev blockiert | Fallback; später eigene Domain |
| Free-Limit überschritten | harte Fehler, kein Kostenrisiko; Monitoring |
| Missbrauch des Raums | max. 2 Peers, Rate-Limit, Origin-Check |
| Symmetrisches NAT | TURN bleibt zuständig; Signaling hilft nicht |
| Doppelter Sync nach Reconnect | WS-only: gleicher Transport/PC, kein Sync; PC neu/Reload: genau ein Merge-Sync |
| Reload blockiert eigenen Raum | `clientId` in `sessionStorage` ersetzt den Altsocket; `4006` terminal |
| Tab-Duplikat erbt `clientId` | `4006` terminal, kein Auto-Reconnect; Hinweis anzeigen |
| Peer-Registry-Race beim Reload | alten Peer vor neuem Offer räumen; Zuordnung über separate Signalisierungs-Map (§6.4), `createPeerRegistry()` (Limit 2, `self`) bleibt unverändert |
| Toter Room-Link ohne Host | `welcome.peerCount` + Timeout + manueller Fallback |
| Room-ID im manuellen Link | `baseUrl()` nur um `room` bereinigen, `?room` nach Join entfernen |
| Rate-Limit vs. Trickle | Candidate-Batches, 60/10 s; Batch = 1 |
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

## 18. Ausführung in neuen Sessions

Dieser Plan ist die Spezifikation. Die Abarbeitung steht in
`docs/signalling-runbook.md`: kurz genug für eine Session, mit
Ziel · Dateien im Scope · Leseverbot · Befehlen · Gate · Abbruchregel pro
Session.

- Reihenfolge: **S1** Protokoll → **S2** Worker → **S3** Trickle-Transport →
  **S4** Signaling-Client → **S5** App-Integration → **S6** Reconnect →
  **S7** Doku/Deploy.
- S1/S2 laufen ohne `app.js`-Kontext, S3 nur mit `transport/webrtc.js`, S5/S6
  sind die invasiven Phasen und bekommen je eine eigene Session. S3 ist
  ebenfalls invasiv (`transport/webrtc.js`), aber additiv neben dem manuellen
  Pfad.
- Jede Session endet mit grünem `npm test` und einem Commit
  `feat(signal): phase N <kurz>`. Rote Tests = Phase nicht fertig, nicht
  weiterziehen.
- Zeilennummern sind hier bewusst keine: Symbole per `symbol_search` /
  `read_symbol` auflösen. Die Nummern aus der ersten Planfassung waren schon
  nach einem Commit falsch.
- Regel für den Kontext: pro Session nur der eigene Runbook-Abschnitt plus der
  zitierte Plan-Abschnitt; `app.js`/`transport/webrtc.js` nie am Stück lesen.
