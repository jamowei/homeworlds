# Homeworlds — Hinweise für Agenten

Statisches Vanilla-JS-Brett, kein Build, keine Laufzeit-Abhängigkeiten.

- Test: `npm test` (= `node --test`, 177 Tests, unter 1 s). Server fürs UI: `python3 -m http.server 8000`.
Signalling-Rollout: `docs/signalling-runbook.md` — eine Session pro Phase (S1–S7), Plan bleibt Spezifikation (`docs/cloudflare-signalling-plan.md`, §18).
- Regeln und Modulgrenzen: Skills `homeworlds-conventions`, `homeworlds-rules-reference`, `homeworlds-browser-smoke` unter `.pi/skills/`.
- **Nicht ganz lesen:** `homeworlds_handout.pdf` (binär, absichtlich im Repo) und `guide.html` (~100 KB Prosa). Regeltexte stattdessen aus `index.html` oder dem Skill-Reference ziehen.
- Große Quelldateien nur gezielt lesen: `module_report` → `read_symbol` statt Volltext.
