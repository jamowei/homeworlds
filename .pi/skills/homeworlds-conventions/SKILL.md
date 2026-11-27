---
name: homeworlds-conventions
description: "Projektkonventionen des Homeworlds-Boards - statisches Vanilla-JS ohne Build, ES-Module, node --test, Modulgrenzen. Nutze diesen Skill bei jeder Änderung in diesem Repo: neue Funktion, Bugfix, UI-Änderung, Test, Refactoring."
---

# Homeworlds-Konventionen

## Stack
- Reines HTML, CSS, JavaScript. **Kein** Bundler, kein TypeScript, kein Framework.
- `package.json` bleibt ohne `dependencies` / `devDependencies`.
  Ausnahme: `worker/` ist eine separate Deploy-Einheit mit `wrangler` als
  Dev-Dependency in `worker/package.json`; das Root-`package.json` bleibt leer.
- ES-Module mit expliziten `.js`-Endungen.
- Kein Build-Schritt: was im Repo liegt, läuft direkt im Browser.

## Modulkarte
| Pfad | Verantwortung |
|---|---|
| `core/state.js` | Dokumentmodell und alle Regeln, wie sich ein Dokument ändert (rein) |
| `core/io.js` | Import/Export eines Boards |
| `render/svg.js` | SVG-Ausgabe, Piece-Geometrie |
| `presence/messages.js` | Cursor-/Drag-Nachrichten |
| `storage/store.js` | localStorage-Persistenz |
| `transport/hub.js` | Fan-in mehrerer Transporte, Dedupe |
| `transport/broadcast.js` | gleicher Browser |
| `transport/peers.js` | Peer-Registry |
| `transport/webrtc.js` | WebRTC, ICE/STUN/TURN |
| `signalling/codec.js` | Einladungs-/Antwort-Links |
| `signalling/protocol.js` | Signalisierungs-Envelope, Room-ID, `validateSignalMessage` (rein) |
| `transport/signalling.js` | WebSocket-Signalisierungsclient, Reconnect/Backoff |
| `worker/` | Cloudflare-Worker + Durable Object (eigene Deploy-Einheit) |
| `app/status.js` | reine Status-Aggregation und Status-Text (testbar) |
| `app/roles.js` | Rolle je Spiel und Tab (host/guest) über Storage |
| `app/ui.js` | Panels, Gates, Handshake-DOM, Spinner, Fehlerzeilen |
| `app.js` | nur Verdrahtung: DOM-Events, Transporte, WebRTC, Presence |

## Regeln
- Reine Logik gehört in ein Modul, DOM/Netzwerk/Timer nur in `app.js`.
- Signalisierung/Worker betroffen? `homeworlds-signalling` laden; Referenz
  `docs/signalling.md`.
- Dokumente werden **nur** über `applyMessage` / `mergeDocuments` geändert, nie direkt mutiert.
- Jede neue Funktion im Modul bekommt einen Test in `<datei>.test.js` (`node:test` + `node:assert/strict`).
- UI-Texte deutsch, Code und Kommentare englisch. Dateikopf-Kommentar erklären, wofür das Modul da ist.
- Koordinaten in Welt-Einheiten; Kamera, Zoom und Raster über bestehende Helfer, keine eigene Geometrie.

## Token-Haushalt
- Nie im Ganzen lesen: `guide.html` (~100 KB), `assets/homeworlds_handout.pdf` (binär), `styles/style.css`, `styles/play.css`.
- Große Module nur gezielt: `module_report` → `read_symbol` / `read_enclosing` statt Volltext (`app.js`, `render/svg.js`, `core/state.js`).
- Suchläufe mit `-n` und Pfadfilter, Ausgaben auf die Trefferzeilen begrenzen; keine rekursiven `cat`/`grep` über das Repo.
- `npm test` ist billig (unter 1 s) und ersetzt kein Lesen, aber jedes Raten.

## Feature-Rezept
1. `npm test` vorher grün sehen.
2. Betroffenes Modul per `module_report`.
3. Reine Funktion plus Test.
4. Verdrahtung in `app.js` als kleinster Patch.
5. `npm test`.
6. UI betroffen? `homeworlds-browser-smoke`.

## Verifikation
`npm test` grün, `git diff --stat` nur erwartete Dateien, keine neuen Abhängigkeiten in `package.json`.
