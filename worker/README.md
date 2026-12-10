# worker/ — Signalling-Worker (Cloudflare)

Separate Deploy-Einheit, nicht Teil der statischen App. Protokoll,
Close-Codes und Grenzen: `docs/signalling.md`. Aktivierung und Deploy:
`README.md` § „Optional: Signalisierung“.

## Dateien

| Datei | Aufgabe |
| --- | --- |
| `index.js` | Worker-Frontdoor: `GET /health`, `GET /signal` (Upgrade), `GET /turn` (TURN-Credentials), Parameter-/Origin-Prüfung, `env.ROOMS.idFromName(roomId)` |
| `index.test.js` | Frontdoor-Tests: Origin-Gate für `/turn`, Secret-Handhabung, Upstream-Fehler, Preflight, `/health` |
| `room.js` | Durable Object `SignalRoom`: Hibernation-Sockets, `welcome`/`peer-joined`/`peer-left`, Ersetzen (4006), `room-full` (4001), Rate-Limit (4003), TTL-Alarm (`room-expired`, 4004) |
| `room-protocol.js` | reine Raumlogik aus S1 (Rollen, 2-Peer-Limit, Ersetzung, Rate-Limit) |
| `relay-smoke.mjs` | lokaler Relay-Smoke gegen `wrangler dev` |

## Lokal starten

```bash
cd worker
npm install
npx wrangler dev          # http://localhost:8787, /health, /signal und /turn
```

`/turn` braucht `TURN_API_KEY`; lokal aus `worker/.dev.vars` (git-ignoriert):

```sh
echo 'TURN_API_KEY="…"' > worker/.dev.vars   # nur lokal, nie committen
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

- `ALLOWED_ORIGINS` — kommagetrennt, gilt für den `/signal`-Upgrade und für
  `/turn`
- `ALLOW_MISSING_ORIGIN` — `"1"` ausschließlich lokal/dev
- `ROOM_TTL_SECONDS` — Default `7200`; wirkt nach Neustart von
  `wrangler dev` und nur für **neue** Räume (Alarm wird beim ersten Join
  gesetzt)
- `TURN_RATE_LIMIT` / `SIGNAL_RATE_LIMIT` — Anfragen pro
  `CF-Connecting-IP` und Minute an `/turn` bzw. `/signal`, Default `30`/`60`.
  Best effort innerhalb einer Isolate; ein harter Schutz braucht eine
  Cloudflare-Rate-Limiting-Regel
- `TURN_DOMAIN` — Metered-Domain, ohne Schema (z. B. `app.metered.live`)
- `TURN_API_KEY` — **Secret**, nicht Var: `npx wrangler secret put TURN_API_KEY`

### `GET /turn`

Gibt die Metered-`iceServers`-Liste durch (unverändert, `cache-control:
no-store`, CORS nur für erlaubte Origins). Der Key bleibt im Worker: Metereds
Credentials-Endpoint nimmt ihn als Query-Parameter und hat keine
Origin-Beschränkung, ein Key in ausgeliefertem Frontend-Code wäre also von
jeder Seite und jedem Klon nutzbar. Der Origin-Check hält fremde **Browser**-
Seiten ab, ist aber keine Authentifizierung: ein Nicht-Browser-Client kann den
`Origin`-Header fälschen. Deshalb begrenzt der Worker zusätzlich pro IP und
Minute (`TURN_RATE_LIMIT`); für einen harten Schutz kommt eine
Cloudflare-Rate-Limiting-/WAF-Regel auf `/turn` und `/signal` dazu. Fehlt das
Secret: `503 turn not configured`; Upstream-Fehler: `502`; Limit erreicht:
`429 rate limited` mit `retry-after`; fremde Herkunft: `403`, ohne
Upstream-Aufruf.

## Grenzen

- kein Storage für SDP/Candidates/Board-Daten; nur der TTL-Alarm und das
  `expired`-Flag
- keine Logs von SDP, Candidates, voller Raum-ID oder `clientId`
- `/turn` loggt weder Key noch Upstream-URL und gibt beides nie an den Client
- `relay-smoke.mjs` heißt bewusst nicht `*.test.js`/`*-test.mjs`, damit
  `node --test` es nicht einsammelt
