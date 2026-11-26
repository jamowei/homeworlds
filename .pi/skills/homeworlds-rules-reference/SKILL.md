---
name: homeworlds-rules-reference
description: "Nachschlagewerk der Homeworlds-Regeln und Begriffe für UI-Texte, Validierung und Spielzustand - Sterne, Schiffe, Bank, Heimatwelt, Technologien, Katastrophe. Nutze diesen Skill, wenn eine Änderung Spielregeln, Zuglogik, Bank oder Begriffe im Brett berührt."
---

# Homeworlds-Regeln

Vor dem Ändern von Regeltexten oder Regel-Logik: `references/regeln.md` lesen. Keine Regeln aus dem Gedächtnis erfinden.

## Kernbegriffe
- **Aufrecht** = Stern (Sternensystem), **liegend** = Schiff.
- **Bank** = gemeinsamer Vorrat, außerhalb des Spiels, 36 Steine (4 Farben x 3 Größen x 3 Kopien).
- **Heimatwelt** = Sternsystem, in dem ein Spieler sein erstes Schiff aufstellt.
- **Verbunden** = zwei Systeme teilen keine Sterngröße.
- **Eigentümer** eines Steins = wer ihn zuletzt bewegt hat, nicht die Blickrichtung.

## Wo die Regeln im Code liegen
- Dokumentmodell und Zugwirkungen: `core/state.js` (Kommentare am Dateikopf lesen).
- Bank-Geometrie: `BANK` in `core/state.js`.
- Kurzregeln für Nutzer: `index.html`; Strategie: `guide.html`.

## Regeln
- Deutsche Regeltexte nur aus `index.html` / `references/regeln.md` ableiten, Wortlaut möglichst nah halten.
- Wenn eine UI-Aktion eine Regel bräuchte, die im Code nicht existiert: erst fragen (`clarify-not-guess`), nicht implementieren.
- Regel-Logik gehört nach `core/state.js` mit Test, nicht in `app.js`.

## Verifikation
Jede neue Regel-Aussage im Code oder UI hat eine Fundstelle in `references/regeln.md` oder `index.html`.
