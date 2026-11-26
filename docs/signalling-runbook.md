# Runbook — Cloudflare-Signalling umsetzen

Abarbeitung zu `docs/cloudflare-signalling-plan.md`. Der Plan ist die
Spezifikation; hier steht, **was in welcher Session passiert**.

Eine Session = eine Phase. Neuer Chat, Prompt:

> Arbeite Session S3 aus `docs/signalling-runbook.md` ab. Plan-Abschnitte laut
> Briefing lesen, sonst nichts.

## Regeln für jede Session

- Anfang: `npm test 2>&1 | tail -5`. Basis ist **177 pass**. Weicht die Zahl ab,
  erst klären, nicht weiterbauen.
- Ende: `npm test 2>&1 | tail -5` grün **und** ein Commit
  `feat(signal): phase N <kurz>`. Rot = Phase nicht fertig, kein Weiterziehen.
- Nur die im Briefing genannten Dateien/Plan-Abschnitte lesen. `app.js` und
  `transport/webrtc.js` nie am Stück — `module_report` → `read_symbol`.
- Nicht lesen: `guide.html`, `homeworlds_handout.pdf`.
- Tool-Ausgaben filtern (`| tail -12`, `| head`, `grep -n`), keine vollen
  Testläufe oder Session-Logs in den Kontext.
- Bestehendes Verhalten ist Vertrag: der manuelle Link-Flow bleibt ohne
  `SIGNAL_URL` byte-gleich. Additiv patchen, keine Rewrites.
- Unklare Anforderung → `ask_user_question`, nicht raten.

Nützlich: Subagent `scout` für Recon (liefert eine Karte statt Dateiinhalt),
`reviewer` nach jeder invasiven Phase (S3, S5, S6). `/plan` nur für Recon, weil
es Schreibwerkzeuge abschaltet. Am Sessionende `/handoff` statt Compaction.

## Übersicht

| Session | Phase | Scope | Gate |
| --- | --- | --- | --- |
| S1 | Protokoll + Raumlogik | `signalling/protocol.js`, `worker/room-protocol.js` + Tests | Tests grün |
| S2 | Worker + DO | `worker/*` außer `room-protocol.js` | `wrangler dev` + Relay-Test |
| S3 | Trickle-Transport | `transport/ice-queue.js`, `transport/webrtc.js` | manueller Pfad unverändert |
| S4 | Signaling-Client | `transport/signalling.js` | Fake-WS-Tests |
| S5 | App-Integration | `app.js`, `app/ui.js`, `play.html`, `play.css`, `signal.config.js` | Browser-Smoke |
| S6 | Reconnect | `app.js`, `worker/room.js` | Race-Smoke |
| S7 | Doku + Deploy | `README.md`, `worker/wrangler.toml` | Abnahmeliste §15 |

---

## S1 — Protokoll und Raumlogik

**Lesen:** Plan §5, §8.3, §9.1, §13 (Unit-Tests protocol/room-protocol).
**Dateien:** `signalling/protocol.js`, `signalling/protocol.test.js`,
`worker/room-protocol.js`, `worker/room-protocol.test.js`. Nichts anderes.

- `protocol.js`: `isValidRoomId` (Länge exakt 22), `createRoomId` (16 Byte →
  base64url), `encodeSignal`/`decodeSignal`, `validateSignalMessage({role})`.
  Reine Funktionen, kein DOM, kein Netzwerk.
- `room-protocol.js`: Rollen, max. 2 Peers, Ziel-Socket, gleiche `clientId`
  ersetzt Altsocket (→ `4006`, kein `peer-left` für den ersetzten Socket),
  Rate-Limit (60/10 s, `now`/Timestamp-Liste als Parameter), `room-expired`.
- Tests decken die Liste aus Plan §13 ab.

**Gate:** `npm test 2>&1 | tail -5` grün; keine neue Dependency.

## S2 — Worker und Durable Object

**Lesen:** Plan §4, §8, §12, §13 (lokaler Worker-Test).
**Dateien:** `worker/package.json`, `worker/wrangler.toml`, `worker/index.js`,
`worker/room.js`, `worker/README.md` (kurz), `.gitignore`.

- `wrangler` nur in `worker/package.json` (`"type":"module"`, `private`).
- Route `GET /signal` + `GET /health`; Parameter-, Origin- und Größenprüfung;
  `env.ROOMS.idFromName(roomId)`.
- DO: Hibernation, Tags `[clientId, role]`, `peer-joined`/`peer-left`,
  TTL-Alarm nur beim ersten Join, `room-full`/`4001`, ersetzte Sockets
  markieren. Keine SDP-/Candidate-Logs.
- Relay-Test mit zwei Node-Clients (Node 26 hat globales `WebSocket`, keine
  Dependency nötig), dritter Client → `4001`, gleiche `clientId` → `4006`.
- `ALLOW_MISSING_ORIGIN=1` nur lokal/dev.

**Gate:** `cd worker && npx wrangler dev` startet fehlerfrei; Relay-Test
protokolliert Offer/Answer/Candidates und die drei Fehlerfälle.

## S3 — Trickle-Transport (invasiv)

**Lesen:** Plan §6.4 (Sync-Regel, Renegotiation), §9.3, §13 (webrtc-Tests).
Vorher `scout` auf `transport/webrtc.js` für Ankerpunkte.
**Dateien:** `transport/ice-queue.js` + Test, `transport/webrtc.js` + Test.

- `trickle: false` als Default; der bestehende `createOffer`/`createAnswer`-
  Pfad bleibt unverändert (Tests aus 177-Basis dürfen nicht wandern).
- Bei `trickle: true`: nicht auf Gathering warten, `onCandidate` melden,
  `addIceCandidates` puffern bis Remote-Description, `[]` beendet.
- `requireRelay`-Report weiter mitschneiden und in `getDiagnostics().gathering`
  ablegen — die Relay-Warnung darf nicht verschwinden.
- `renegotiate()` auf der **bestehenden** PC, kein zweiter DataChannel,
  `answered = false`. `acceptRenegotiation(blob)` für den Gast.
- `createAnswer()` und der `acceptAnswer()`-Guard bleiben unangetastet; neue
  Pfade additiv daneben.

**Gate:** `npm test 2>&1 | tail -5` grün inkl. neuer Tests; manueller
Link-Handshake im Browser unverändert (zwei Tabs, Copy-Paste).

## S4 — Signaling-Client

**Lesen:** Plan §9.2, §5 (Fehlercodes), §13 (signalling-Tests).
**Dateien:** `transport/signalling.js`, `transport/signalling.test.js`.

- `createSignallingClient({url, roomId, clientId, role, onMessage, onStatus,
  onError})`; `connect`, `send`, `sendCandidates`, `close`, `isOpen`,
  `generation`.
- Puffer vor `open` max. 32; Überlauf = Fehler + Puffer leeren (nie das Offer
  still verwerfen). Während `reconnecting` `offer`/`answer`/`candidate`
  verwerfen.
- Terminale Codes `4000/4001/4004/4005/4006` beenden den Reconnect.
- Keine WebRTC-Logik, kein DOM. **Nicht** in `hub` einhängen.

**Gate:** Fake-WebSocket-Tests grün (Backoff, Cap, terminale Codes,
`generation`).

## S5 — App-Integration (invasiv)

**Lesen:** Plan §6.1, §6.2, §6.3, §6.5, §10, §7. `scout` auf `app.js` für
`createGame`, `attachWebRtc`, `receiveRemote`, `baseUrl`, `clearInviteHash`,
`__hwDiagnostics`.
**Dateien:** `app.js`, `app/ui.js`, `play.html`, `play.css`, `signal.config.js`.

- `signal.config.js` mit leerem `SIGNAL_URL` als Default (checkbar wie
  `turn.config.js`).
- Host: `createGameViaSignal()` — Reihenfolge wie `createGame()`;
  `attachWebRtc()` nur beim Erstaufbau.
- Gast: `?room` in Tab-State, URL-Cleanup nur für `room`, `joinViaSignal()`.
- Fallback: Fehlerzeile + „Manuellen Link verwenden“, manueller Link ohne
  Room-ID.
- Diagnose: `signalConnected`, `roomIdHash` (vorberechnet), `reconnectAttempts`,
  `lastSignalError`.
- `wireSignalledWebRtc()`; Signaling-Client nie an `hub.add()`.

**Gate:** `npm test` grün; Browser-Smoke mit leerem `SIGNAL_URL` (manueller
Flow unverändert) und mit lokalem Worker (zwei isolierte Chrome-Kontexte
verbinden ohne Copy-Paste). Skill `homeworlds-browser-smoke`.

## S6 — Reconnect (invasiv)

**Lesen:** Plan §6.4, §6.3, §11, §13 (Browser-Smoke). `scout` auf `app.js`
(Peer-Registry, `syncedTransports`, Resume-Gate) und `worker/room.js`.
**Dateien:** `app.js`, `worker/room.js`, `worker/room-protocol.js` (nur falls
Regel fehlt), Tests.

- WS-only: gleicher Transport/PC, `renegotiate()`, **kein**
  `attachWebRtc()`/`teardownWebRtc()`, kein zweites `hello`/`sync`.
- PC `failed`/Reload: neuer PC + DataChannel, genau ein Merge-Sync.
- `hw.signal.v1.clientId` / `hw.signal.v1.room` in `sessionStorage`; terminale
  Codes löschen nur den Room-State.
- `4006` terminal + Hinweis „in einem anderen Tab geöffnet“.
- `pagehide`: `bye` + Close.
- DO: ersetzter Socket markiert, kein spätes `peer-left`.
- Reload-Race: alten Peer vor neuem Offer räumen.

**Gate:** Smoke-Fälle aus Plan §13 (Gast-Reload, Host-Reload, Tab-Duplikat,
DevTools → Offline/Online, Raum abgelaufen) protokolliert; genau ein Sync.

## S7 — Doku und Deployment

**Lesen:** Plan §11, §12, §15. **Dateien:** `README.md`,
`worker/wrangler.toml`, `worker/README.md`, Plan-Checkboxen.

- README: Aktivierung über `signal.config.js`, `wrangler dev`/`deploy`,
  `ALLOWED_ORIGINS`, Free-Tier, „100% lokal“ relativieren, Worker-Ausnahme zur
  Dependency-Regel.
- `wrangler deploy`, `GET /health`, `wrangler tail` zeigt nur Metadaten.
- Abnahmeliste §15 durchgehen und abhaken.

**Gate:** alle Punkte aus §15 belegt (Befehl oder Smoke-Notiz), `npm test`
grün, Root-`package.json` ohne Dependencies.

---

## Befehle

```bash
npm test 2>&1 | tail -5                 # Gate
python3 -m http.server 8000             # App: http://localhost:8000/play.html
cd worker && npx wrangler dev           # Worker lokal
cd worker && npx wrangler deploy        # S7
git add -A && git commit -m "feat(signal): phase N <kurz>"
```

## Offene Punkte vor S2/S7

- Cloudflare-Account und `workers.dev`-Subdomain vorhanden?
- `ALLOWED_ORIGINS`: nur `http://localhost:8000` oder schon eine echte URL?
- `SIGNAL_URL` im Repo leer lassen (Default) — Deploy-URL nicht committen.
