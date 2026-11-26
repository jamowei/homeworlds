#!/usr/bin/env bash
#
# Pi Coding Agent – Setup für den Dev Container
# ---------------------------------------------------------------
# - installiert den Pi CLI (offizielles npm-Paket, user-lokal, ohne sudo)
# - installiert eine kosten-/qualitätsoptimierte Auswahl an Pi-Extensions & Skills
# - leicht erweiterbar: neue Pakete einfach in die Arrays unten eintragen
#
# Erwartete Umgebung: OPENROUTER_API_KEY (optional – sonst /login openrouter in Pi)
#
set -euo pipefail

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

# ---------------------------------------------------------------
# 1) Pi CLI installieren (offizielles npm-Paket)
# ---------------------------------------------------------------
log "Installiere Pi Coding Agent CLI"
npm install -g --ignore-scripts @earendil-works/pi-coding-agent

# ---------------------------------------------------------------
# 2) Pi-Extensions (Token-/Qualitätsfokus für günstige Modelle)
#    Neue Extensions hier einfach ergänzen, z. B. "pi-simplify"
# ---------------------------------------------------------------
PI_EXTENSIONS=(
  "pi-mcp-adapter"
  "pi-web-access"
  "modern-web-guidance"
  "pi-lens"
  "cc-safety-net"
  "pi-subagents"
  "@juicesharp/rpiv-ask-user-question"
  "@juicesharp/rpiv-todo"
  "pi-starline"
  "pi-caveman"
)

# ---------------------------------------------------------------
# 3) Pi-Skills (Workflow-Struktur für zuverlässige Entwicklung)
#    Neue Skills hier einfach ergänzen
# ---------------------------------------------------------------
PI_SKILLS=(
  "pi-hermes-memory"
)

# ---------------------------------------------------------------
# 4) Extensions und Skills installieren
# ---------------------------------------------------------------
install_packages() {
  local kind="$1"; shift
  for pkg in "$@"; do
    log "Installiere ${kind}: ${pkg}"
    pi install "npm:${pkg}" || echo "WARNUNG: Installation von ${pkg} fehlgeschlagen"
  done
}

install_packages "Extension" "${PI_EXTENSIONS[@]}"
install_packages "Skill" "${PI_SKILLS[@]}"

# ---------------------------------------------------------------
# 5) Pi-Beispiel-Extensions als Symlinks (handoff)
#    Quellen liegen im global installierten Pi-Paket. Pfad über
#    `npm root -g` auflösen statt hart kodieren: überlebt Node- und
#    Prefix-Wechsel, an denen feste Pfade brechen.
#
#    plan-mode wird NICHT mehr verlinkt: dessen `/todos` kollidiert mit
#    @juicesharp/rpiv-todo (Pi benennt Duplikate in `todos:1`/`todos:2` um,
#    der blanke Befehl ist dann tot) und seine Schrittliste konkurriert pro
#    Turn mit dem `todo`-Tool. Ersatz ist der eigene Fork `plan-gate` unter
#    ~/.pi/agent/extensions/plan-gate/ — nur Read-only-Gate, kein Todo-State.
#    Der Ordner liegt im Host-Mount und überlebt Rebuilds, wird hier also
#    nicht angelegt.
# ---------------------------------------------------------------
PI_PACKAGE_ROOT="$(npm root -g)/@earendil-works/pi-coding-agent"
EXTENSIONS_DIR="$HOME/.pi/agent/extensions"

# rel = Pfad relativ zu examples/extensions/ (Datei oder Unterordner)
link_pi_example() {
  local rel="$1"
  local src="$PI_PACKAGE_ROOT/examples/extensions/$rel"
  local dest="$EXTENSIONS_DIR/$rel"
  if [ ! -e "$src" ]; then
    echo "WARNUNG: ${src} fehlt (Pi-Version ohne dieses Beispiel) - ${rel} übersprungen"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  ln -sfn "$src" "$dest"
  log "Extension verlinkt: ${dest} -> ${src}"
}

# /handoff: Kontext in neue Session übernehmen statt lossy Compaction
link_pi_example "handoff.ts"
# /plan: Read-only-Recon liegt in ~/.pi/agent/extensions/plan-gate (eigener Fork).

# ---------------------------------------------------------------
# 6) pi-lens: typos-Runner abschalten
#    Der Spellchecker flaggt deutsche UI-Texte als englische Tippfehler
#    und ist global-only, ein Projekt-.pi-lens.json wird ignoriert. Das
#    globale Config-File liegt außerhalb des gemounteten Agent-Ordners und
#    muss daher bei jedem Container-Neubau geschrieben werden.
# ---------------------------------------------------------------
configure_pi_lens() {
  local dir="$HOME/.pi-lens"
  mkdir -p "$dir"
  if [ -f "$dir/config.json" ]; then
    node -e '
      const fs = require("fs");
      const file = process.argv[1];
      let current = {};
      try { current = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      current.typos = { ...(current.typos ?? {}), enabled: false };
      fs.writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
    ' "$dir/config.json"
  else
    printf '{\n  "typos": { "enabled": false }\n}\n' > "$dir/config.json"
  fi
  log "pi-lens-Config geschrieben: $dir/config.json (typos aus)"
}

configure_pi_lens

# ---------------------------------------------------------------
# 7) Fertig – Zusammenfassung
# ---------------------------------------------------------------
log "Fertig!"
if command -v pi >/dev/null 2>&1; then
  echo "Pi installiert: $(pi --version 2>/dev/null || pi -v 2>/dev/null || echo 'v1.x')"
fi
echo
echo "  Starte Pi mit:            pi"
echo "  Extensions/Skills:        pi install npm:<paket>   oder Eintrag in die Arrays oben"
echo "  API-Key setzen:           export OPENROUTER_API_KEY=sk-or-...   (oder /login openrouter)"
echo
