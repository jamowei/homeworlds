---
name: homeworlds-signalling
description: "Cloudflare-Signalisierung des Homeworlds-Boards - Worker, Durable Object, WebSocket-Client, Raum-Links, TURN-Route. Nutze diesen Skill bei Änderungen an signalling/protocol.js, transport/signalling.js, transport/ice-queue.js, worker/ oder signal.config.js sowie immer wenn Raum-Links, Reconnect, Close-Codes oder der Signalisierungs-Smoke betroffen sind."
---

# Homeworlds-Signalisierung

Zwei Browser verbinden sich über einen Cloudflare-Worker (WebSocket + Durable
Object) statt per Copy-Paste-Einladung. Nur Signaling läuft über Cloudflare,
das Board bleibt Peer-to-Peer. Ohne `SIGNAL_URL` läuft exakt der manuelle Flow
weiter — das ist ein gültiger Modus, kein Fehlerzustand.

## Wo was steht

- Protokoll v1, Close-Codes, Limits, Deploy-Gate: `docs/signalling.md`.
- Betrieb (aktivieren, lokal starten, deployen, Fork): `README.md`
  § „Optional: Signalisierung“ und `worker/README.md`.
- Gate-Evidenz des Rollouts: `docs/signalling-smoke.md`.
- Wahrheit über Details: `signalling/protocol.js`, `worker/room-protocol.js`
  plus ihre Tests. Vor einer Änderung an der Message-Shape zuerst
  `docs/signalling.md` § Nachrichten lesen.

## Modulgrenzen

| Pfad | Regel |
| --- | --- |
| `signalling/protocol.js` | rein, kein DOM, kein WebSocket; jede Änderung dort braucht den Gegenpart in `worker/room-protocol.js` |
| `transport/signalling.js` | WS-Client ohne DOM; Backoff/terminale Codes nur hier, nicht in `app.js` |
| `transport/ice-queue.js` | rein, puffert bis `setRemoteDescription` |
| `transport/webrtc.js` | Signalisierung nur additiv; der manuelle Pfad muss unverändert weiterlaufen |
| `worker/` | eigene Deploy-Einheit mit `wrangler`; **nie** Dependencies ins Root-`package.json` |
| `app.js` | nur Verdrahtung; keine Protokoll-Logik, keine Timer für Reconnect |

`roomId`/`clientId` niemals loggen — Diagnose zeigt nur einen Hash. Keine
SDP-/Candidate-Inhalte in Logs oder Doku.

## Verifikation

1. `npm test` (256 Tests, unter 1 s) — jeder Worker-Logikfall liegt in
   `worker/room-protocol.test.js`, nicht in `worker/index.js`/`worker/room.js`.
2. Lokaler Worker, wenn `worker/` betroffen ist:
   ```sh
   cd worker && npm install
   npx wrangler dev --var ALLOW_MISSING_ORIGIN:1
   node relay-smoke.mjs ws://localhost:8787/signal --allow-missing-origin
   ```
   `ALLOW_MISSING_ORIGIN` nur lokal; `worker/wrangler.toml` hält `"0"`.
3. UI/Reconnect betroffen: zwei **isolierte** Chrome-Kontexte
   (`chrome-devtools` / `chrome-devtools-2`), `?room=`-Link, dann
   `__hwDiagnostics()` prüfen: `signalConnected === true`, gleicher
   `roomIdHash` in beiden Kontexten, `reconnectAttempts 0`,
   `lastSignalError null`. Reconnect nicht am Code raten, sondern am Gate
   `docs/signalling-smoke.md` (S6/S7) entlang prüfen.
4. Vor dem Commit die drei Greps aus `docs/signalling.md` § „Vor einem Commit
   prüfen“ (committete `wss://`-Adresse, kein `ws://localhost`-Rest, kein
   TURN-Key in `turn.config.js`).
5. Gate-Zeile in `docs/signalling-smoke.md` ergänzen — nur grüne Befunde, nur
   Befehlsauszug und Ergebnis.

## Fallen

- Origin wird **exakt** verglichen und trägt keinen Pfad: `https://user.github.io`
  ja, `https://user.github.io/homeworlds` nein. Sonst `403` beim Upgrade.
- `?room` muss vor dem Join aus der URL in den Tab-State wandern; der manuelle
  Fallback-Link enthält keine Room-ID.
- Terminale Codes (`4000`/`4001`/`4004`/`4005`/`4006`) beenden den Reconnect;
  `4002`/`4003` nicht. Ein neuer terminaler Code gehört in die Tabelle in
  `docs/signalling.md` **und** in den Test in `transport/signalling.test.js`.
- Reconnect nach reinem WS-Abbruch darf kein zweites `hello`/`sync` auslösen;
  nach `failed`/Reload genau ein Merge-Sync.
- `relay-smoke.mjs` heißt absichtlich nicht `*-test.mjs`, damit `node --test`
  es nicht einsammelt.
