# Signalisierung — Referenz

Stand: 2026-11-27. Umgesetzt und deployt (`homeworlds-signal.jamowei.workers.dev`,
Protokoll v1). Dieses Dokument ersetzt den früheren Umsetzungsplan und das
Session-Runbook: es beschreibt das **Ergebnis** (Protokoll, Grenzen, Codes),
nicht mehr die Abarbeitung.

- Ablauf für Menschen (aktivieren, lokal starten, deployen, Fork): `README.md`
  § „Optional: Signalisierung“ und `worker/README.md`.
- Gate-Evidenz des Rollouts (eine Zeile pro geprüftem Fall):
  `docs/signalling-smoke.md`.
- Wahrheit über Details: `signalling/protocol.js`, `worker/room-protocol.js`
  und ihre Tests.

Der Worker vermittelt **nur** Signalisierung (SDP, ICE, Rollen). Board-Daten
bleiben Peer-to-Peer über den DataChannel; Cloudflare sieht keine Züge.

## Verbindung

```text
wss://<worker-host>/signal?room=<roomId>&client=<clientId>&role=host|guest
```

| Parameter | Format | Bedeutung |
| --- | --- | --- |
| `room` | `^[A-Za-z0-9_-]{22,64}$` | Raum-Geheimnis; `createRoomId()` liefert 22 Zeichen (16 Byte base64url) |
| `client` | `^[A-Za-z0-9_-]{8,64}$` | pro Tab, in `sessionStorage`; Zuordnung bei Reconnect |
| `role` | `host` \| `guest` | Host bietet an, Gast antwortet |

Tab-Duplikat erbt `clientId`: der neue Socket ersetzt den alten, der alte
bekommt `4006` und darf nicht reconnecten.

## Nachrichten (JSON, max. 64 KB)

| Typ | Richtung | Payload | Bedeutung |
| --- | --- | --- | --- |
| `welcome` | Server → Client | `{v:1, peerCount, role}` | WS ist bereit |
| `peer-joined` | Server → Host | `{peerCount:2, clientId, replaced}` | Gast ist verbunden |
| `peer-left` | Server → Client | `{role, clientId}` | anderer Socket ist weg |
| `offer` | Host → Gast | `{blob}` | voller WebRTC-Blob `{v,role,gameId,sdp}` |
| `answer` | Gast → Host | `{blob}` | voller WebRTC-Blob |
| `candidate` | beide | `{candidates:[…], ufrag}` | gebatchte ICE-Kandidaten; `[]` = Ende |
| `bye` | beide | `{}` | bewusstes Verlassen |
| `room-full` | Server → Client | `{code:4001}` | dritter Peer abgewiesen |
| `room-expired` | Server → Client | `{code:4004}` | TTL abgelaufen |
| `error` | Server → Client | `{code, message}` | validierbarer Fehler |

Regeln, die beim Ändern einer Message-Shape mitwandern müssen:

- Host bietet an, Gast antwortet. Kein Glare. Das DO puffert keine
  Offer/Answer-Nachrichten.
- Unbekannter `type` wird **verworfen, ohne Close**. Jede andere ungültige Form
  (kein JSON, Pflichtfeld fehlt, > 64 KB) ergibt `4002` + Close.
- `peer-joined.replaced` ist nur `true`, wenn dabei ein alter Socket derselben
  `clientId` geschlossen wurde (Gast-Reload, Tab-Duplikat). Der Host entscheidet
  daran, ob er ein neues Offer schickt.
- Jeder `candidate`-Batch trägt den `ufrag` seiner SDP-Generation; der Empfänger
  verwirft Batches mit altem `ufrag`.
- Keine Board-Nachrichten (`move`, `flip`, `sync`, `hello`) über den Worker.
- Rate-Limit: 60 Nachrichten / 10 s pro Socket, Candidate-Batch zählt als eine.
- `roomId` und `clientId` werden nie geloggt (Diagnose zeigt nur einen Hash).

## Fehlercodes

| Code | Bedeutung | Terminal |
| --- | --- | --- |
| `4000` | ungültige Room-ID / Parameter | ja |
| `4001` | Raum voll (dritter Peer) | ja |
| `4002` | Nachricht ungültig / zu groß | nein, Reconnect erlaubt |
| `4003` | Rate-Limit | nein, Reconnect erlaubt |
| `4004` | Raum abgelaufen | ja |
| `4005` | falsche Rolle / Protokollfehler | ja |
| `4006` | Socket ersetzt (anderer Tab / Reload) | ja |

Terminal heißt: `transport/signalling.js` beendet den Reconnect, löscht den
Room-State und zeigt den Fallback. Origin-Ablehnung ist dagegen HTTP `403`
(`origin not allowed`), kein Close-Code — sonst wäre sie von `4000` nicht
unterscheidbar.

## Worker und Durable Object

- Routen: `GET /health` (Deploy-Check, ohne Origin-Check), `GET /signal`
  (WebSocket-Upgrade, Origin gegen `ALLOWED_ORIGINS`), `GET /turn`
  (TURN-Credentials, Key als Secret; siehe `worker/README.md`).
- Front-Door-Rate-Limit pro `CF-Connecting-IP` und Minute: 30 für `/turn`,
  60 für `/signal` (`TURN_RATE_LIMIT`/`SIGNAL_RATE_LIMIT` in
  `worker/wrangler.toml`), Antwort `429` mit `retry-after`. Best effort
  innerhalb einer Isolate; ein harter Schutz braucht eine
  Cloudflare-Rate-Limiting-Regel.
- Ein Durable Object `SignalRoom` pro `room`: max. 2 offene Sockets, Tags für
  `clientId`/`role`, Hibernation-fähig.
- TTL: Alarm nur beim **ersten** Join gesetzt (`ROOM_TTL_SECONDS`, Default
  7200 s = 2 h). Reconnect verlängert nicht. Eine geänderte Var wirkt erst nach
  Neustart und nur auf neue Räume.
- Ersetzen-Regel: alter Socket wird markiert, bekommt `bye` + Close `4006`,
  **dann** zählen nur offene Sockets; sein spätes `webSocketClose` erzeugt kein
  `peer-left`.
- Kein Storage außer dem TTL-Alarm; keine Inhalte in Logs.

## Client-Seite

| Modul | Aufgabe |
| --- | --- |
| `signalling/protocol.js` | Envelope, Room-ID, `validateSignalMessage` (rein, kein DOM) |
| `transport/signalling.js` | WS-Client, Backoff 1/2/4/8/15 s (max. 6 Versuche), Ping, terminale Codes, `generation()` |
| `transport/ice-queue.js` | Remote-Candidates puffern bis `setRemoteDescription` |
| `transport/webrtc.js` | Trickle (`onCandidate`, `addIceCandidates`), `renegotiate()`, Gast-`acceptRenegotiation()` |

Reconnect-Semantik: bei reinem WS-Abbruch bleibt Transport und
`RTCPeerConnection` stehen (kein zweites `hello`/`sync`). Bei `failed` oder
Reload gibt es einen neuen PC + DataChannel und danach genau **ein**
Merge-Sync. `#room=` (bzw. ein altes `?room=`) wird direkt nach der Übernahme
aus der URL entfernt und nur im Tab-State gehalten; der manuelle
Fallback-Link enthält keine Room-ID. Neue Links nutzen das Fragment, damit die
Raum-ID nie im HTTP-Request oder in Server-Logs landet.

## Vor einem Commit prüfen

Beide Bedingungen müssen halten (sonst rot, nicht committen):

```sh
grep -nE "^export const SIGNAL_URL = 'wss://homeworlds-signal\.jamowei\.workers\.dev/signal';$" signal.config.js
! grep -nE "'ws://localhost:8787/signal'" signal.config.js   # nur Smoke-Wert
! grep -nE "apiKey: '[^']+" turn.config.js                  # TURN-Key bleibt Secret
```

`ALLOWED_ORIGINS` und `SIGNAL_URL` gehören zusammen: ein Origin trägt keinen
Pfad, für `https://jamowei.github.io/homeworlds/play.html` gehört
`https://jamowei.github.io` in die Liste. Für einen eigenen Deploy/Fork beide
Stellen ändern (plus `TURN_API_KEY`).

## Grenzen

- Kein Spielserver, keine Raum-Historie, kein Login, kein Build-Schritt.
- Kein Token für Einladungen: die Room-ID ist das Geheimnis. Rollen-Spoofing
  durch den Link-Inhaber ist für Hobby akzeptiert.
- Signalisierung hilft nicht gegen symmetrisches NAT — dafür bleibt TURN
  zuständig.
- Offen aus der Abnahme: das Latenzziel „unter 3 Sekunden im LAN“ wurde nie
  gemessen (nicht im Browser-Smoke messbar).
