# Signalling — Smoke- und Gate-Protokoll

Ein Eintrag pro geprüftem Gate-Punkt, eine Zeile, committet. Ersetzt
Session-Logs: nur Befehlsauszug und Ergebnis, keine SDP-/TURN-Inhalte, keine
Room-ID (nur Hash). Nur grüne Gate-Zeilen — ein roter Befund gehört ins
Handoff, nicht hierher.

Format:

```text
- [Phase] Fall — Befehl/Auszug — Ergebnis
```

## S1 — Protokoll und Raumlogik

- [S1] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 201` / `pass 201` / `fail 0` (177 Alt-Tests unverändert, 24 neu)
- [S1] Neue Pfade einzeln — `node --test signalling/protocol.test.js worker/room-protocol.test.js` — beide Dateien melden: `tests 24` / `pass 24` / `fail 0`
- [S1] Raum-ID-Länge — `createRoomId()` 50× — jeweils `length === 22`, base64url, `isValidRoomId` true
- [S1] Ersetzungsregel — `joinRoom` mit gleicher `clientId` — Alt-Socket: `bye` + Close `4006`, neuer Socket joint, spätes `leaveRoom` liefert keine Aktion; `peer-joined.replaced` false (frisch) / true (Ersatz)
- [S1] Rate-Limit — 61. Nachricht in 10 s — `error`/Close `4003`, beide Peers bleiben im Raum; Candidate-Batch zählt als 1
- [S1] Raum abgelaufen — `expireRoom` + später Join — beide Sockets `room-expired` + Close `4004`, später Join ebenfalls `4004`

## S2 — Worker lokal

- [S2] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 201` / `pass 201` / `fail 0` (177 Alt-Tests + 24 aus S1 unverändert, S2 hat keine `node --test`-Dateien)
- [S2] `npm install` + `wrangler dev` — `cd worker && npm install && npx wrangler dev --var ALLOW_MISSING_ORIGIN:1` — startet fehlerfrei, `Ready on http://localhost:8787`, `GET /health` → `200`
- [S2] Relay-Smoke — `cd worker && node relay-smoke.mjs ws://localhost:8787/signal --allow-missing-origin` — `smoke: 15 cases ok`
- [S2] Relay, Offer/Answer/Candidates — zwei Node-Clients — `offer` beim Gast, `answer` beim Host, `candidate`-Batch (auch `candidates:[]`) jeweils beim Gegenüber angekommen (nur Typen protokolliert)
- [S2] `peer-joined.replaced` — erster Gast-Join / Gast-Reload — frisch `false`, Ersatz `true`; Host sieht beim Ersetzen `bye` + Close `4006`
- [S2] `4001` Raum voll — dritter Client — `room-full` + Close `4001`
- [S2] `4006` ohne `peer-left` — gleiche `clientId` (Gast-Reload und Host-Duplikat) — Alter Socket `bye` + Close `4006`, kein `peer-left` am neuen Socket und am Host (400 ms Fenster), neuer Socket joint normal
- [S2] `4002` — kein JSON bzw. > 64 KB — `error`/Close `4002`, danach Rejoin derselben `clientId` auf denselben Raum mit `welcome`
- [S2] `4005` — `offer` vom Gast — `error`/Close `4005` (terminal)
- [S2] `4003` — 61. Nachricht in 10 s — `error`/Close `4003`
- [S2] unbekannter `type` — `{type:"definitely-not-a-signal-type"}` — keine Antwort, kein Close; danach relayt ein gültiger `candidate`-Batch weiter
- [S2] Origin erlaubt — `Origin: http://localhost:8000` am `/signal`-Upgrade — `101`
- [S2] Origin fehlt (ohne Flag) — `curl -H 'Upgrade: websocket' … '/signal?room=AAAAAAAAAAAAAAAAAAAAAA&client=client0001&role=guest'` — `403` / `origin not allowed`, kein Close `4000`
- [S2] Origin fremd — `curl --include -H 'Origin: https://evil.example' …` — `403` / `origin not allowed`; Gegenprobe mit `Origin: http://localhost:8000` → `101`
- [S2] `/health` ohne `Origin` — `curl -s http://localhost:8787/health` — `200` / `{"ok":true,...}`
- [S2] Worker-Logs — erst Marker `grep -c 'GET /signal'` = 29, dann `grep -E 'sdp|ice-ufrag|clientId|room='` — kein Treffer
- [S2] `ALLOW_MISSING_ORIGIN` vor Commit — `worker/wrangler.toml` — `"0"`

## S3 — Trickle-Transport

- [S3] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 219` / `pass 219` / `fail 0` (177 Alt-Tests + 24 aus S1 unverändert, 18 neu)
- [S3] Neue Pfade einzeln — `node --test transport/ice-queue.test.js transport/webrtc.test.js` — beide Dateien melden: `tests 38` / `pass 38` / `fail 0`
- [S3] Manueller Link-Handshake unverändert — zwei isolierte Tabs, Copy-Paste von Einladung und Antwort — Statuszeile in beiden Tabs „Verbunden mit Gast · direkt“, Board-Zug `yellow-small-1` in beiden auf dem Brett (gespiegelte Koordinaten), keine Konsolenfehler

## S4 — Signaling-Client

- [S4] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 239` / `pass 239` / `fail 0` (177 Alt-Tests + 24 aus S1 + 18 aus S3 unverändert, 20 neu)
- [S4] Neue Pfade einzeln — `node --test transport/signalling.test.js` — `tests 20` / `pass 20` / `fail 0` (Fake-WebSocket: Puffer/Cap, Reconnecting-Drop, `generation()` inkl. `beginRenegotiation()`, Backoff 1/2/4/8/15 s, Cap nach 6 Versuchen, terminale Codes ohne Retry, `4002`/`4003` mit Reconnect)

## S5 — App-Integration

## S6 — Reconnect

## S7 — Abnahme
