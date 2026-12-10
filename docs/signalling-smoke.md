# Signalling — Smoke- und Gate-Protokoll

Rollout abgeschlossen 2026-11-27 (S1–S7 grün, Deploy live, `npm test` 256/256).
Die Läufe unten sind historische Evidenz aus der Node-Zeit; die Kommandos
bleiben unverändert. Seit der Umstellung auf Bun gilt `bun test` (siehe
`README.md`). Referenz ist `docs/signalling.md`.

Ein Eintrag pro geprüftem Gate-Punkt, eine Zeile, committet. Ersetzt
Session-Logs: nur Befehlsauszug und Ergebnis, keine SDP-/TURN-Inhalte, keine
Room-ID (nur Hash). Nur grüne Gate-Zeilen — ein roter Befund gehört in den
Bericht, nicht hierher. Neue Zeilen unten anhängen, nicht umsortieren.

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

- [S5] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 239` / `pass 239` / `fail 0` (177 Alt-Tests + 24 aus S1 + 18 aus S3 + 20 aus S4 unverändert; S5 hat keine `node --test`-Dateien, Gate ist der Browser-Smoke)
- [S5] Zwei getrennte Kontexte, leerer `SIGNAL_URL` — `create-game` → manueller Link `play.html#hw2=…` (kein `?room`), Antwort einfügen — beide Tabs „Verbunden mit … · direkt“, `signalConnected === false`, kein `signal-note`/Fallback-Knopf, `GET /signal`-Zähler unverändert (`65 → 65`)
- [S5] Zwei getrennte Kontexte, lokaler Worker — Host `Neues Spiel erstellen` + Gast `?room=<roomId>` in getrenntem Chrome-Kontext, kein Copy-Paste — `__hwDiagnostics().signalConnected === true` in **beiden** Kontexten, `roomIdHash` in beiden gleich, `reconnectAttempts 0`, `lastSignalError null`, Status „Verbunden mit … · direkt“
- [S5] Upgrade pro Kontext — `grep -c 'GET /signal'` vor/nach dem frischen Durchlauf — `62 → 64` (genau ein Upgrade pro Kontext, keine Reconnect-Duplikate)
- [S5] `?room`-Cleanup — Gast-Tab direkt nach dem Öffnen des Raum-Links — `location.href = …/play.html` (Parameter vor dem WS-Connect entfernt), Gate „Einladung annehmen“
- [S5] Worker nicht erreichbar — `SIGNAL_URL = ws://localhost:9999/signal` — Fehlerzeile „Signalisierung beendet: signalling reconnect limit reached“ nach 6 Versuchen, „Manuellen Link verwenden“ sichtbar
- [S5] Gast-Link, Host fehlt — `?room=AAAAAAAAAAAAAAAAAAAAAA` ohne Host — „Gastgeber ist nicht im Raum …“, „Manuellen Link verwenden“ sichtbar, Raum-Parameter entfernt
- [S5] Zwei Tabs gleicher Kontext — `play.html?game=bctest1` in zwei Tabs, danach `Neues Spiel erstellen` — BroadcastChannel verbindet („Verbunden mit HostA“, `signalConnected === false`), `GET /signal`-Zähler unverändert (`65 → 65`)
- [S5] Diagnose kopieren — `JSON.stringify(__hwDiagnostics())` — kein SDP-Text (`v=0`/`a=candidate`), kein `ice-ufrag`, keine TURN-Credentials, Room-ID nur als `roomIdHash`; Felder `signalConnected`/`roomIdHash`/`reconnectAttempts`/`lastSignalError` vorhanden

## S6 — Reconnect

- [S6] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 244` / `pass 244` / `fail 0` (177 Alt-Tests + 24 S1 + 18 S3 + 20 S4 unverändert, 5 neu in `worker/room-protocol.test.js`)
- [S6] Neue Pfade einzeln — `node --test worker/room-protocol.test.js` — `tests 17` / `pass 17` / `fail 0` (12 vor S6 + 5 neu: Reload-Race, Routing nach Gast-Reload, Host-Duplikat, spätes `peer-left`, `4004` vor `4006`)
- [S6] Gast-Reload — Gast-Tab neu laden, „Verbindung erneuern“ — gleicher Raum/`roomIdHash`, `role: guest`, richtige `gameId`, genau **ein** neues `connect-sync true` am Host (1 → 2), kein `reject`/keine Fehlerzeile
- [S6] Host-Reload — Host-Tab neu laden — Resume-Gate „Weiterspielen“, „Verbindung erneuern“ öffnet neuen Raum für dieselbe `gameId`, alter Raum bleibt ohne Host
- [S6] Host-Reload (Gast-Sicht) — Gast setzt „Verbindung erneuern“ im hostlosen Raum — „Gastgeber ist nicht im Raum …“, „Manuellen Link verwenden“ sichtbar (`peer-left`-Pfad zeigt dieselbe Zeile)
- [S6] Tab-Duplikat — Duplikat-Tab mit geerbter `clientId` — alter Tab: „In einem anderen Tab geöffnet. Das Spiel läuft dort weiter.“ (`4006`, `terminal: true`, `fallback` versteckt, `reconnectAttempts 0`); Duplikat-Tab verbindet zum Host, gleicher `roomIdHash`
- [S6] Reconnect nach WS-Abbruch — `wrangler dev` gestoppt → Status „Verbindung wird wiederhergestellt …“ → Worker neu gestartet — wieder verbunden, `reconnectAttempts 0`, **kein** neues `connect-sync` (Host 2 → 2, Gast 1 → 1), kein zweites `hello`/`sync`
- [S6] Raum abgelaufen — `ROOM_TTL_SECONDS = "60"` (isolierte Worker-Kopie des Dev-Laufs), `wrangler dev` neu, neuer Raum, ~60 s — `room-expired`/Close `4004` terminal, „Diese Einladung ist abgelaufen. Erstelle einen neuen Link.“, „Manuellen Link verwenden“ sichtbar, `reconnectAttempts 0`; `git diff worker/wrangler.toml` leer
- [S6] `connect-sync`-Kriterium — temporärer `console.debug('[Homeworlds signal] connect-sync', transport === webrtc)` in `onConnected()` nach dem Guard — genau eine `true`-Zeile pro neuem Transport nach Reload, keine nach WS-only-Reconnect; Log vor dem Commit entfernt

## S7 — Abnahme

- [S7] Gesamtlauf — `npm test 2>&1 | grep -E '^ℹ (tests|pass|fail)'` — `tests 244` / `pass 244` / `fail 0` (unverändert zu S6; S7 hat keine neuen Tests)
- [S7] Worker-Protokoll (Re-Run, keine neuen Pfade) — `node --test worker/room-protocol.test.js` — `tests 17` / `pass 17` / `fail 0` (enthält den `room-expired`-Fall für das 2-h-TTL)
- [S7] Root ohne Dependencies — `grep -nE '"(dev)?[dD]ependencies"' package.json` — kein Treffer; `wrangler` steht nur in `worker/package.json`
- [S7] TTL-Default — `grep -n 'ROOM_TTL_SECONDS' worker/wrangler.toml` — `21:ROOM_TTL_SECONDS = "7200"` (Default, keine Session-Messung)
- [S7] Lokaler Wrangler-State ignoriert — `git check-ignore -v worker/.wrangler/tmp/x` — `.gitignore:3:worker/.wrangler/`
- [S7] §15 lokal belegbar — `npm test` + Verweise auf S1–S6-Zeilen — manueller Flow/Worker aus/BroadcastChannel/`?room`/Gast-Link ohne Host → S5; Host-/Gast-Reload/terminale Codes `4004`/`4006`/kein zweites `hello` → S6; Rate-Limit `4003` → S1/S2; Origin/keine SDP-Logs/dritter Peer/`4001` → S2; Latenz-Ziel und `wrangler tail` bleiben offen (kein Deploy)
- [S7] Deploy-Kontrolle — `curl -s https://homeworlds-signal.jamowei.workers.dev/health` — `200` / `{"ok":true,"service":"homeworlds-signal"}
- [S7] Origin, Deploy-Gegenprobe — `curl --http1.1 -H 'Origin: …' -H 'Upgrade: websocket' … '/signal?room=…&role=host&client=…'` — `Origin: https://jamowei.github.io` → `403`, `Origin: https://jamowei.github.io/homeworlds` → `101`: ein Origin trägt **keinen** Pfad, der Pfad-Eintrag in `ALLOWED_ORIGINS` konnte nie passen → Fix auf `https://jamowei.github.io` in `worker/wrangler.toml` (Redeploy nötig)
- [S7] Zwei isolierte Kontexte gegen den Deploy — Host `Neues Spiel erstellen`, Gast `?room=…` in getrenntem Chrome-Kontext (`chrome-devtools` / `chrome-devtools-2`), kein Copy-Paste — beide `signalConnected: true`, gleicher `roomIdHash`, `reconnectAttempts 0`, `lastSignalError null`, Status „Verbunden mit GastB · direkt“ / „Verbunden mit HostA · direkt“, `path.summary` „direkt (host → host)“
- [S7] Board-Sync über den Deploy — Host „Zurücksetzen“ (Bank 36) — Board-Dokument in beiden Kontexten `5202` Byte, gleicher Hash `834757036`, `resetVersion 1`
- [S7] Gast-Reload gegen den Deploy — Gast-Tab neu laden, „Verbindung erneuern“ — gleicher `roomIdHash`, `connectionState connected`, kein `reject`/keine Fehlerzeile, Host bleibt „Verbunden mit GastB · direkt“ (Merge-Sync-Zählung wie in S6, nicht erneut instrumentiert)
- [S7] Worker nicht erreichbar — `SIGNAL_URL = 'ws://localhost:9999/signal'` (Deploy-Äquivalent zu „Worker aus“), „Verbindung erneuern“ — 6 Versuche, `lastSignalError {code: "1006"}`, Gate-Zeile „Der Signalisierungs-Server antwortet nicht. Nutze den manuellen Link.“, Fallback-Knopf führt zum Default-Gate und räumt `hw.signal.v1.room`
- [S7] Manueller Flow ohne `SIGNAL_URL` — Hash-Invite + Antwort in zwei isolierten Kontexten — beide „Verbunden mit … · direkt“, `signalConnected false`, `roomIdHash null`
- [S7] Origin-Fix live — `wrangler deploy` nach dem Fix, gleiche Sonde — `https://jamowei.github.io` → `101`, `https://jamowei.github.io/homeworlds` → `403`, `https://evil.example` → `403`, `http://localhost:8000` → `101`
- [S7] `wrangler tail` — `cd worker && npx wrangler tail --format=json` während einer echten Session (Host + Gast über den Deploy) — 4 DO-Events, Felder nur `durableObjectId`, `scriptVersion`, `entrypoint`, `webSocketEventType`, `outcome`; kein `url`-Feld, kein Treffer für die Room-ID, für `sdp`/`a=candidate`/`ice-ufrag`/`turn:` (0 Treffer)
- [S7] TURN über den Worker — `GET /turn` am Deploy mit `Origin: https://jamowei.github.io` nach `wrangler secret put TURN_API_KEY` — `200`, 4 TURN-Server (`authenticated`), `access-control-allow-origin` gespiegelt, `cache-control: no-store`; `Origin: https://evil.example` und ohne `Origin` je `403`; `wrangler secret list` zeigt nur `TURN_API_KEY`; `turn.config.js` im Baum leer (kein `apiKey`-Literal); alter Key im Metered-Dashboard entfernt — Gegenprobe am Upstream: `GET /api/v1/turn/credentials?apiKey=<alter Key>` → `401 {"error":"Invalid API Key"}`, `/turn` mit dem neuen Secret weiter `200`
- [S7] Offen nach dem Deploy — nur noch das Latenzziel aus §15 „unter 3 Sekunden“ (nicht in der Session messbar, nur im LAN-Lauf)
- [S7] Vor-Commit-Gate `signal.config.js` (vor dem Nachtrag) — `grep -nE "^export const SIGNAL_URL = '';" signal.config.js` + `! grep -nE "wss?://" signal.config.js` — `15:export const SIGNAL_URL = '';` + kein Scheme-Literal (Kommentare ohne `ws://`/`wss://`, Dev-Adresse steht in `README.md`/`worker/README.md`)
- [S7] Gate nach dem Nachtrag — `grep -nE "^export const SIGNAL_URL = 'wss://homeworlds-signal\.jamowei\.workers\.dev/signal';$" signal.config.js` + `! grep -nE "'ws://localhost:8787/signal'" signal.config.js` + `! grep -nE "apiKey: '[^']+" turn.config.js` — alle drei halten; Live-Seite liefert jetzt `wss://…workers.dev/signal`, Kurzlink `?room=…` und `GET /turn` mit TURN-Servern
- [S7] Nachtrag live geprüft — `https://jamowei.github.io/homeworlds/play.html`: Host „Neues Spiel erstellen“ → `?room=`-Link, `signalConnected true`, `turnServers 4` (TURN über `/turn`)
- [S7] Nachtrag live, zwei isolierte Kontexte nach dem Push — Host `Neues Spiel erstellen` → `?room=…` im Kontext `chrome-devtools`, Gast öffnet denselben Link im Kontext `chrome-devtools-2` — beide `signalConnected true`, gleicher `roomIdHash`, „Verbunden mit HostLive · direkt“ / „Verbunden mit GastLive · direkt“, `path` „direkt (host → host)“, `turnServers 4` in beiden, `?room` nach dem Join aus der Adresse entfernt, keine Fehlerzeile (Screenshot der geöffneten Live-Seite mit „Verbunden mit GastLive · direkt“ in der Statusleiste)
