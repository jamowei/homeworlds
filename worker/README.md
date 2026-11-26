# worker/ — Signalling-Worker (Cloudflare)

Separate Deploy-Einheit, nicht Teil der statischen App. Spezifikation:
`docs/cloudflare-signalling-plan.md` §4/§5/§8; Ablauf:
`docs/signalling-runbook.md`.

## Dateien

| Datei | Aufgabe |
| --- | --- |
| `index.js` | Worker-Frontdoor: `GET /health`, `GET /signal` (Upgrade), Parameter-/Origin-Prüfung, `env.ROOMS.idFromName(roomId)` |
| `room.js` | Durable Object `SignalRoom`: Hibernation-Sockets, `welcome`/`peer-joined`/`peer-left`, Ersetzen (4006), `room-full` (4001), Rate-Limit (4003), TTL-Alarm (`room-expired`, 4004) |
| `room-protocol.js` | reine Raumlogik aus S1 (Rollen, 2-Peer-Limit, Ersetzung, Rate-Limit) |
| `relay-smoke.mjs` | lokaler Relay-Smoke gegen `wrangler dev` |

## Lokal starten

```bash
cd worker
npm install
npx wrangler dev          # http://localhost:8787, /health und /signal
```

Node-Testclients senden keinen `Origin`-Header. Für den Relay-Smoke deshalb
`ALLOW_MISSING_ORIGIN=1` **nur lokal**:

```bash
npx wrangler dev --var ALLOW_MISSING_ORIGIN:1
node relay-smoke.mjs ws://localhost:8787/signal --allow-missing-origin
```

`worker/wrangler.toml` hält `ALLOW_MISSING_ORIGIN = "0"`; ohne Flag wird ein
Upgrade ohne `Origin` mit HTTP 403 `origin not allowed` abgelehnt. `/health`
bleibt in jedem Fall offen (Deploy-Check).

## Konfiguration (`wrangler.toml`)

- `ALLOWED_ORIGINS` — kommagetrennt, gilt nur für den `/signal`-Upgrade
- `ALLOW_MISSING_ORIGIN` — `"1"` ausschließlich lokal/dev
- `ROOM_TTL_SECONDS` — Default `7200`; wirkt nach Neustart von
  `wrangler dev` und nur für **neue** Räume (Alarm wird beim ersten Join
  gesetzt)

## Grenzen

- kein Storage für SDP/Candidates/Board-Daten; nur der TTL-Alarm und das
  `expired`-Flag
- keine Logs von SDP, Candidates, voller Raum-ID oder `clientId`
- `relay-smoke.mjs` heißt bewusst nicht `*.test.js`/`*-test.mjs`, damit
  `node --test` es nicht einsammelt
