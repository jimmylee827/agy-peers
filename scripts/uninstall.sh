#!/usr/bin/env bash
set -euo pipefail

NODE_BIN="/usr/local/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi

PURGE=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    -h|--help)
      echo "Usage: $(basename "$0") [--purge]"
      echo "Removes agy-peers symlink, Antigravity plugin/sidecar, shared skill, and Claude hooks/MCP."
      echo "User data in ~/.agy-peers is preserved unless --purge is passed."
      exit 0
      ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

STAMP="$(date +%Y%m%d-%H%M%S)"

rm -f "$HOME/.local/bin/agy-peers"
rm -rf "$HOME/.gemini/config/plugins/agy-peers"
if [[ -L "$HOME/.claude/skills/agy-peers" ]]; then
  rm -f "$HOME/.claude/skills/agy-peers"
else
  rm -rf "$HOME/.claude/skills/agy-peers"
fi

if [[ -f "$HOME/.gemini/config/config.json" ]]; then
  cp "$HOME/.gemini/config/config.json" "$HOME/.gemini/config/config.json.bak.$STAMP"
  "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  if (cfg.plugins) delete cfg.plugins["agy-peers"];
  if (cfg.sidecars) delete cfg.sidecars["agy-peers/delivery"];
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  ' "$HOME/.gemini/config/config.json"
fi

if [[ -f "$HOME/.claude.json" ]]; then
  cp "$HOME/.claude.json" "$HOME/.claude.json.bak.$STAMP"
  "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  if (cfg.mcpServers) delete cfg.mcpServers["agy-peers"];
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  ' "$HOME/.claude.json"
fi

if [[ -f "$HOME/.claude/settings.json" ]]; then
  cp "$HOME/.claude/settings.json" "$HOME/.claude/settings.json.bak.$STAMP"
  "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  if (cfg.hooks) {
    for (const ev of Object.keys(cfg.hooks)) {
      if (!Array.isArray(cfg.hooks[ev])) continue;
      cfg.hooks[ev] = cfg.hooks[ev].filter((g) =>
        !(Array.isArray(g.hooks) && g.hooks.some((h) => typeof h.command === "string" && h.command.includes("agy-peers")))
      );
    }
  }
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  ' "$HOME/.claude/settings.json"
fi

if [[ $PURGE -eq 1 ]]; then
  rm -rf "$HOME/.agy-peers"
  echo "Uninstalled agy-peers and purged ~/.agy-peers."
else
  echo "Uninstalled agy-peers. Preserved data in ~/.agy-peers (re-run with --purge to remove)."
fi
