# Homeworlds

Eine kleine Web-App ohne Abhängigkeiten für das Spiel **Homeworlds**:
eine Kurzreferenz-Seite sowie ein interaktives Spielbrett, das zwei Spieler im
Browser gemeinsam spielen können.

- `index.html` – Kurzreferenz zu den Regeln (Deutsch)
- `guide.html` – Strategie-Guide
- `play.html` – das interaktive, gemeinsame Spielbrett (lokal, oder
  Peer-to-Peer zwischen zwei Browsern per WebRTC)
- `styles/` – `style.css` (Grundlayout, Farb-Tokens) und `play.css` (Brett)
- `assets/` – `favicon.svg` und `homeworlds_handout.pdf`

Alles ist statisch: reines HTML, CSS und JavaScript, ohne Build-Schritt und
ohne Laufzeit-Abhängigkeiten. Das Spielbrett läuft standardmäßig 100 % lokal
(manueller Link oder BroadcastChannel im selben Browser); optional kommt ein
separater Signalisierungs-Worker für kurze Raum-Links hinzu (siehe unten).

## Starten

Den Ordner über HTTP ausliefern:

```sh
python3 -m http.server 8000
```

Danach <http://localhost:8000/> öffnen.

## Spielbrett

Die Spielfläche trägt ein festes Raster aus 100-Einheiten-Quadraten. Beim
Loslassen rastet jeder Stein auf dem nächsten freien Rasterpunkt ein; ist der
Punkt besetzt, rutscht er zum nächsten freien Punkt – zuerst seitlich, dann nach
oben oder unten. Ein Punkt trägt höchstens einen Stein. Das Raster ist reine
Geometrie, wird nicht im Board gespeichert und ist auf beiden Geräten gleich.
In der Bank wird nicht eingerastet.

## Tests

Voraussetzung ist [Bun](https://bun.sh/) (getestet mit 1.4); Bun bringt den
Test-Runner mit, es gibt nichts zu installieren.

```sh
bun test
```

## Deployment (GitHub Pages)

Die Seite wird über `.github/workflows/pages.yml` als Artefakt
veröffentlicht. Der Workflow kopiert nur die Laufzeitdateien nach `_site`;
Tests, `docs/`, `worker/`, `package.json`, `.pi/` und Tooling landen nicht auf
der Seite.

Einmalig in GitHub einstellen: **Settings → Pages → Source = „GitHub
Actions“**. Solange dort „Deploy from a branch“ steht, publiziert weiterhin der
ganze Branch, und der Deploy-Schritt des Workflows schlägt fehl (die Seite
bleibt dabei erreichbar).

Empfohlen: Branch Protection für `main` (Review + Status-Check), damit kein
Direkt-Push ungeprüft live geht. GitHub Pages setzt keine eigenen
Security-Header; CSP und Referrer-Policy stehen deshalb als `<meta>` in den drei
HTML-Dateien. Wird `SIGNAL_URL` auf einen anderen Worker-Host geändert, muss
dieser dort in `connect-src` ergänzt werden.

## Optional: Signalisierung (kurze Raum-Links)

Ohne Signalisierung verbinden sich zwei Browser per manuellem Einladungs-/
Antwort-Link oder per BroadcastChannel im selben Browser. Mit Signalisierung
gibt es kurze `#room=`-Links über einen kleinen Cloudflare-Worker; dann
verbinden sich zwei getrennte Browser ohne Copy-Paste. Das ist der Default
dieser Seite: `signal.config.js` enthält die Adresse des deployten Workers.

1. Adresse in `signal.config.js`:
   - ausgeliefert: `export const SIGNAL_URL =
     'wss://homeworlds-signal.jamowei.workers.dev/signal';` (eine HTTPS-Seite
     darf nur sichere Sockets öffnen)
   - lokale Entwicklung am Worker: `export const SIGNAL_URL =
     'ws://localhost:8787/signal';`
   - `export const SIGNAL_URL = '';` schaltet die Signalisierung ab; dann läuft
     alles wie ohne Worker (manueller Link), ohne Fehlerzeile.
2. Worker starten bzw. deployen:

   ```sh
   cd worker
   bun install
   bunx wrangler dev      # http://localhost:8787, /health, /signal und /turn
   bunx wrangler deploy   # braucht `wrangler login` oder CLOUDFLARE_API_TOKEN
   ```

3. `ALLOWED_ORIGINS` in `worker/wrangler.toml` muss die Herkunft der Seite
   enthalten, die das Brett ausliefert (kommagetrennt, gilt für den
   `/signal`-Upgrade und für `/turn`; `/health` bleibt ohne Origin-Check
   offen). Der Wert wird **exakt** mit dem `Origin`-Header verglichen, und ein
   Origin trägt keinen Pfad: für `https://user.github.io/homeworlds/play.html`
   gehört `https://user.github.io` hinein. `ALLOW_MISSING_ORIGIN` nur lokal für
   Bun-Testclients auf `"1"` setzen.

`GET /health` liefert `{"ok":true}` und ist der Deploy-Check.

**Eigener Deploy / Fork.** Dann gehören drei Stellen zusammen: die Adresse in
`signal.config.js`, `ALLOWED_ORIGINS` in `worker/wrangler.toml` und das
TURN-Secret `TURN_API_KEY` (`bunx wrangler secret put TURN_API_KEY`). Mit der
committeten Adresse, aber fremder Herkunft, antwortet der Worker auf den
Upgrade mit `403`; das Brett zeigt die Fehlerzeile und den manuellen Fallback.

Bleibt `SIGNAL_URL` leer, verhält sich die App exakt wie bisher: manueller
Link, kein Netzwerk zum Worker. Ein Worker-Ausfall ist eingeplant — dann
erscheint eine Fehlerzeile und „Manuellen Link verwenden“ bleibt verfügbar.
Ein Raum läuft 2 h nach dem ersten Join ab (`ROOM_TTL_SECONDS` in
`worker/wrangler.toml`). Der Worker begrenzt zusätzlich die Anfragen pro IP und
Minute (`TURN_RATE_LIMIT`/`SIGNAL_RATE_LIMIT`, Default 30/60) — großzügig
bemessen, damit normales Spielen nie anschlägt; ein harter Schutz gegen
verteilte Angriffe braucht zusätzlich eine Cloudflare-Rate-Limiting-Regel.

`worker/` ist die einzige Ausnahme zur Regel „keine Abhängigkeiten“: die
Deploy-Einheit hat `wrangler` als Dev-Dependency in `worker/package.json`. Das
Root-`package.json` bleibt ohne Dependencies.

Free-Tier (Cloudflare, Stand des Plans §12): 100.000 Worker-Requests und
100.000 Durable-Object-Requests pro Tag, 10 ms CPU je Request, 5 GB
DO-Speicher (SQLite). Abgerechnet wird grob: ein WebSocket-Upgrade = 1
Worker- + 1 DO-Request, Signaling-Nachrichten 20:1, ein TTL-Alarm = 1 Request
— zusammen etwa 6 Requests pro Partie. Limitüberschreitung führt im Free-Plan
zu Fehlern, nicht zu Rechnungen.

## Optional: TURN-Relay

Standardmäßig verbinden sich beide Spieler direkt über öffentliche STUN-Server.
Hinter einem symmetrischen NAT klappt das nicht; dafür kann optional ein
TURN-Relay von [Metered](https://www.metered.ca/) genutzt werden. Das
TURN-Passwort wird zur Laufzeit geladen und steht nicht im Repo.

**Mit Worker (Default).** Ist `SIGNAL_URL` gesetzt, holt die Seite ihre
TURN-Zugangsdaten von `https://<worker-host>/turn` — abgeleitet aus
`SIGNAL_URL`, kein zusätzliches Feld in `turn.config.js`. Der Metered-API-Key
liegt als Secret im Worker:

```sh
cd worker
bunx wrangler secret put TURN_API_KEY   # einmalig, nicht im Repo
```

Der Worker prüft den `Origin` gegen `ALLOWED_ORIGINS`, bevor er den Key
benutzt. Das ist die einzige wirksame Beschränkung: Metereds
Credentials-Endpoint nimmt den Key als Query-Parameter und kennt **keine**
Origin-Bindung — ein Key in ausgeliefertem Frontend-Code funktioniert von
jeder Seite, jedem Klon und aus `curl`. Deshalb steht hier keiner. Fehlt das
Secret, antwortet `/turn` mit `503` und das Brett bleibt STUN-only.

**Ohne Worker.** Wer das Brett ohne Signalisierungs-Worker betreibt, kann in
`turn.config.js` eine eigene Metered-Domain und den credential-gebundenen
API-Key eintragen (Details als Kommentar in der Datei). Diese Felder haben
Vorrang vor der Worker-Route. Dann gilt: der Key ist öffentlich, also nur für
Spieltische verwenden, die nicht geteilt werden.

Bleiben beide Wege leer, läuft alles rein über STUN. Ein bereits
veröffentlichter Key gilt als verbrannt — im Metered-Dashboard rotieren oder
deaktivieren, Nutzung beobachten und die Credential-TTL kurz halten.

## Verbindung, STUN und Diagnose

- STUN wird bei jedem Verbindungsaufbau während der ICE-Sammlung abgefragt. Es
  ermittelt die öffentliche Adresse der Gegenstelle; klappt damit eine direkte
  Verbindung, fließt der Datenverkehr peer-to-peer. Nur wenn kein direktes
  Kandidatenpaar funktioniert, wird das konfigurierte TURN-Relay genutzt.
- Die Browser-Konsole (F12) zeigt unter `[Homeworlds WebRTC]`, welche
  ICE-Server konfiguriert sind, welche Kandidatentypen (`host`, `srflx`,
  `relay`) gesammelt wurden, ob STUN/TURN Fehler meldet und ob die Verbindung
  am Ende direkt oder über das Relay läuft. Nach dem Verbinden steht das auch
  in der Statusleiste („· direkt“ bzw. „· über Relay“).
- Im Einladungsfenster gibt es bei einem Fehler „Diagnose kopieren“; die
  Zwischenablage enthält dann einen JSON-Bericht ohne Zugangsdaten.
- Ein Antwort-Link hat kein festes Ablaufdatum. Er funktioniert aber nur,
  solange der Tab mit der erzeugten Einladung offen bleibt; nach „Übernehmen“
  wartet die App bis zu 25 Sekunden auf die Verbindung.

## Credits

**Homeworlds** ist ein echtes Brettspiel von [Looney Labs][store]. Es ist ein
Icehouse-Spiel, das mit Looney Pyramids gespielt wird. Dieses Projekt ist ein
inoffizieller Fan-Helfer; die gesamte Anerkennung für Design und Regeln des
Spiels gebührt Looney Labs und den Designern des Spiels.

Wenn dir das Spielen hier gefällt, unterstütze bitte das Original: kaufe eine
physische Ausgabe im [Looney-Labs-Shop][store].

- Homeworlds bei Looney Labs: <https://store.looneylabs.com/products/homeworlds>
- Looney Labs: <https://www.looneylabs.com/>

[store]: https://store.looneylabs.com/products/homeworlds

*Homeworlds*, *Icehouse* und *Looney Pyramids* sind Marken von Looney Labs.
Dieses Projekt steht in keiner Verbindung zu Looney Labs und wird von ihnen
nicht unterstützt.

## Lizenz

[MIT](LICENSE)
