---
name: homeworlds-browser-smoke
description: "Manueller Smoke-Test des Spielbretts im Browser - Server starten, zwei Tabs, WebRTC-Konsole und Diagnose prüfen. Nutze diesen Skill nach Änderungen an play.html, play.css, app.js oder transport/webrtc.js und immer wenn Verbindung, Einladung, Sync oder Drag and Drop betroffen sind."
---

# Browser-Smoke-Test

## Server
`python3 -m http.server 8000` im Repo-Root starten, dann `http://localhost:8000/play.html`.

## Browser
`chrome-devtools`-MCP (in `.mcp.json`; für zwei isolierte Kontexte zusätzlich `chrome-devtools-2`): `new_page` → `evaluate_script` → `list_console_messages`. Auf `[Homeworlds WebRTC]` filtern.

Signalling-Gate: zwei MCP-Server `chrome-devtools` / `chrome-devtools-2`, je ein Tab pro Server (beide `--isolated`, also getrennte Chrome-Kontexte). Zwei Tabs im selben Kontext üben nur den BroadcastChannel-Pfad und sind für dieses Gate ungültig.

## Checks
1. Seite lädt ohne Konsolenfehler, Board und Bank sichtbar.
2. Zwei Tabs: Einladung erzeugen, Antwort-Link im zweiten Tab übernehmen, nach "Übernehmen" verbinden.
3. Statusleiste zeigt "· direkt" oder "· über Relay".
4. Stein ziehen: rastet auf den nächsten freien Rasterpunkt ein, ein Punkt trägt höchstens einen Stein.
5. Kamera: Zoom und Pan ändern die Ansicht, Reload stellt sie wieder her (localStorage).
   Handshake prüfen: `#gate-title` = „Einladung annehmen“ beim Öffnen eines Host-Links, Statuszeile nach dem Antwort-Link = „Verbunden mit <Name> · direkt“ oder „· über Relay“.
6. Reset setzt das Board zurück, ohne die Seite zu verlassen.
7. Fehlerfall: "Diagnose kopieren" liefert JSON ohne Zugangsdaten.

## Regeln
- Ohne Server und Browser-Check keine Behauptung über UI oder WebRTC.
- Screenshot oder Konsolenauszug in den Bericht, nicht nur "sieht gut aus".

## Verifikation
Konsolenausgabe und Statuszeile zitiert, mindestens ein Screenshot nach der Änderung.
