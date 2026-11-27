# Homeworlds — Hinweise für Agenten

Statisches Vanilla-JS-Brett, kein Build, keine Laufzeit-Abhängigkeiten.

- Test: `npm test` (= `node --test`, 256 Tests, unter 1 s). Server fürs UI: `python3 -m http.server 8000`.
Signalisierung: Protokoll/Codes/Limits in `docs/signalling.md`, Betrieb in `README.md` und `worker/README.md`, Rollout-Evidenz in `docs/signalling-smoke.md`. Plan und Runbook sind nach dem Rollout entfernt.
- Regeln und Modulgrenzen: Skills `homeworlds-conventions`, `homeworlds-rules-reference`, `homeworlds-browser-smoke` unter `.pi/skills/`.
- **Nicht ganz lesen:** `assets/homeworlds_handout.pdf` (binär, absichtlich im Repo) und `guide.html` (~100 KB Prosa). Regeltexte stattdessen aus `index.html` oder dem Skill-Reference ziehen.
- Große Quelldateien nur gezielt lesen: `module_report` → `read_symbol` statt Volltext.
