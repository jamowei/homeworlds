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

## S3 — Trickle-Transport

## S4 — Signaling-Client

## S5 — App-Integration

## S6 — Reconnect

## S7 — Abnahme
