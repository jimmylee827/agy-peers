#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="/usr/local/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi

APPLY=0
WITH_CLAUDE=0
WITH_AGY_RULE=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--dry-run] [--apply] [--with-claude] [--with-agy-rule]

Safe, idempotent installer for agy-peers.
Defaults to --dry-run (preview only, makes zero host changes).

Options:
  --dry-run        Print exact planned actions without modifying any files (default)
  --apply          Apply installation to ~/.local/bin, ~/.agy-peers, ~/.gemini/config/plugins/agy-peers,
                   ~/.gemini/config/config.json, and ~/.claude/skills/agy-peers
  --with-claude    Also register agy-peers stdio MCP in ~/.claude.json and Claude Code hooks in
                   ~/.claude/settings.json (avoids duplicate MCP in Antigravity when claude-mcp sync is active)
  --with-agy-rule  Also append the /btw bus_join opt-in rule to ~/.claude/ANTIGRAVITY.md

Guarantees:
  - NEVER touches managed claude-to-agy-sync mirrors (~/.gemini/config/plugins/claude-*, ~/.gemini/GEMINI.md)
  - Creates timestamped .bak backups before modifying any existing JSON or Markdown config
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) APPLY=0 ;;
    --apply) APPLY=1 ;;
    --with-claude) WITH_CLAUDE=1 ;;
    --with-agy-rule) WITH_AGY_RULE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage; exit 2 ;;
  esac
done

CLI_LINK="$HOME/.local/bin/agy-peers"
AGY_PLUGIN_DIR="$HOME/.gemini/config/plugins/agy-peers"
AGY_CONFIG="$HOME/.gemini/config/config.json"
CLAUDE_SKILL_DIR="$HOME/.claude/skills/agy-peers"
CLAUDE_JSON="$HOME/.claude.json"
CLAUDE_SETTINGS="$HOME/.claude/settings.json"
CLAUDE_AGY_MD="$HOME/.claude/ANTIGRAVITY.md"
STAMP="$(date +%Y%m%d-%H%M%S)"

# Detect whether claude-to-agy-sync mirrors ~/.claude.json into claude-mcp
HAS_CLAUDE_MCP_SYNC=0
if [[ -d "$HOME/.gemini/config/plugins/claude-mcp" ]]; then
  HAS_CLAUDE_MCP_SYNC=1
fi

echo "=== agy-peers install plan (mode: $([[ $APPLY -eq 1 ]] && echo APPLY || echo DRY-RUN)) ==="
echo "  Repo:              $REPO_DIR"
echo "  Node:              $NODE_BIN"
echo "  1. CLI symlink:    $CLI_LINK -> $REPO_DIR/bin/agy-peers.mjs"
echo "  2. Init state:     $HOME/.agy-peers/ (0700), bus.db (0600), hmac.key (0600)"
echo "  3. AGY plugin:     $AGY_PLUGIN_DIR/ (plugin.json, hooks.json, sidecars/delivery/sidecar.json)"
if [[ $WITH_CLAUDE -eq 1 && $HAS_CLAUDE_MCP_SYNC -eq 1 ]]; then
  echo "     (omitting plugin mcp_config.json because claude-mcp sync mirrors ~/.claude.json)"
else
  echo "     (+ mcp_config.json with eager: true on all 10 tools)"
fi
echo "  4. AGY config:     $AGY_CONFIG (enable plugins.agy-peers + sidecars['agy-peers/delivery'])"
echo "  5. Shared skill:   $CLAUDE_SKILL_DIR -> $REPO_DIR/skill (symlink to SSOT; mirrored to Antigravity automatically)"
if [[ $WITH_CLAUDE -eq 1 ]]; then
  echo "  6. Claude MCP:     $CLAUDE_JSON (add mcpServers['agy-peers'])"
  echo "  7. Claude hooks:   $CLAUDE_SETTINGS (add SessionStart, SessionEnd, PreToolUse, PostToolUse, UserPromptSubmit, Stop)"
else
  echo "  6-7. Claude Code:  (skipped — pass --with-claude to configure ~/.claude.json & ~/.claude/settings.json)"
fi
if [[ $WITH_AGY_RULE -eq 1 ]]; then
  echo "  8. AGY /btw rule:  $CLAUDE_AGY_MD (append agy-peers /btw opt-in rule if missing)"
else
  echo "  8. AGY /btw rule:  (skipped — pass --with-agy-rule to update ~/.claude/ANTIGRAVITY.md)"
fi

if [[ $APPLY -eq 0 ]]; then
  echo ""
  echo "Dry-run complete. Re-run with --apply (and optionally --with-claude --with-agy-rule) to install."
  exit 0
fi

# 1. CLI symlink
mkdir -p "$HOME/.local/bin"
chmod +x "$REPO_DIR/bin/agy-peers.mjs" "$REPO_DIR/bin/agy-peers-mcp.mjs" "$REPO_DIR/bin/agy-peers-daemon.mjs"
ln -sfn "$REPO_DIR/bin/agy-peers.mjs" "$CLI_LINK"

# 2. Initialize ~/.agy-peers/
"$NODE_BIN" "$REPO_DIR/bin/agy-peers.mjs" init >/dev/null

# 3. Unmanaged Antigravity plugin (NEVER touches claude-* mirrors)
mkdir -p "$AGY_PLUGIN_DIR/sidecars/delivery"
cp "$REPO_DIR/plugin/plugin.json" "$AGY_PLUGIN_DIR/plugin.json"
"$NODE_BIN" -e '
const fs = require("fs");
const repo = process.argv[1];
const nodeBin = process.argv[2];
const outDir = process.argv[3];
const includeMcp = process.argv[4] === "1";

const rewrite = (s) => s.replaceAll("{{NODE_BIN}}", nodeBin).replaceAll("{{REPO_DIR}}", repo);
const strHooks = rewrite(fs.readFileSync(repo + "/plugin/hooks.json", "utf8"));
fs.writeFileSync(outDir + "/hooks.json", strHooks);

const sidecar = JSON.parse(rewrite(fs.readFileSync(repo + "/plugin/sidecars/delivery/sidecar.json", "utf8")));
fs.writeFileSync(outDir + "/sidecars/delivery/sidecar.json", JSON.stringify(sidecar, null, 2) + "\n");

const mcpTarget = outDir + "/mcp_config.json";
if (includeMcp) {
  const mcp = JSON.parse(rewrite(fs.readFileSync(repo + "/plugin/mcp_config.json", "utf8")));
  fs.writeFileSync(mcpTarget, JSON.stringify(mcp, null, 2) + "\n");
} else if (fs.existsSync(mcpTarget)) {
  fs.unlinkSync(mcpTarget);
}
' "$REPO_DIR" "$NODE_BIN" "$AGY_PLUGIN_DIR" "$([[ $WITH_CLAUDE -eq 1 && $HAS_CLAUDE_MCP_SYNC -eq 1 ]] && echo 0 || echo 1)"

# 4. Enable plugin + sidecar in ~/.gemini/config/config.json
if [[ -f "$AGY_CONFIG" ]]; then
  cp "$AGY_CONFIG" "$AGY_CONFIG.bak.$STAMP"
fi
"$NODE_BIN" -e '
const fs = require("fs");
const p = process.argv[1];
let cfg = {};
if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, "utf8"));
cfg.plugins = cfg.plugins || {};
cfg.plugins["agy-peers"] = { ...(cfg.plugins["agy-peers"] || {}), enabled: true };
cfg.sidecars = cfg.sidecars || {};
cfg.sidecars["agy-peers/delivery"] = { ...(cfg.sidecars["agy-peers/delivery"] || {}), enabled: true };
fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
' "$AGY_CONFIG"

# 5. Install shared skill as a symlink into SSOT ~/.claude/skills/agy-peers -> $REPO_DIR/skill
mkdir -p "$HOME/.claude/skills"
if [[ -d "$CLAUDE_SKILL_DIR" && ! -L "$CLAUDE_SKILL_DIR" ]]; then
  rm -rf "$CLAUDE_SKILL_DIR"
fi
ln -sfn "$REPO_DIR/skill" "$CLAUDE_SKILL_DIR"

# 6-7. Optional Claude Code MCP + Hooks
if [[ $WITH_CLAUDE -eq 1 ]]; then
  if [[ -f "$CLAUDE_JSON" ]]; then
    cp "$CLAUDE_JSON" "$CLAUDE_JSON.bak.$STAMP"
  fi
  "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.argv[1];
  const nodeBin = process.argv[2];
  const repo = process.argv[3];
  let cfg = {};
  if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers["agy-peers"] = {
    type: "stdio",
    command: nodeBin,
    args: [repo + "/bin/agy-peers-mcp.mjs"]
  };
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  ' "$CLAUDE_JSON" "$NODE_BIN" "$REPO_DIR"

  if [[ -f "$CLAUDE_SETTINGS" ]]; then
    cp "$CLAUDE_SETTINGS" "$CLAUDE_SETTINGS.bak.$STAMP"
  fi
  "$NODE_BIN" -e '
  const fs = require("fs");
  const p = process.argv[1];
  const nodeBin = process.argv[2];
  const repo = process.argv[3];
  let cfg = {};
  if (fs.existsSync(p)) cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  cfg.hooks = cfg.hooks || {};

  const ensureHook = (eventName, entry) => {
    cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName]) ? cfg.hooks[eventName] : [];
    const cmd = entry.hooks[0].command;
    const exists = cfg.hooks[eventName].some((g) =>
      Array.isArray(g.hooks) && g.hooks.some((h) => typeof h.command === "string" && h.command.includes("agy-peers"))
    );
    if (!exists) cfg.hooks[eventName].push(entry);
  };

  ensureHook("SessionStart", {
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude session-start`, timeout: 10 }]
  });
  ensureHook("SessionEnd", {
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude session-end`, timeout: 10 }]
  });
  ensureHook("PreToolUse", {
    matcher: "mcp__agy-peers__.*",
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude pre-tool-use`, timeout: 10 }]
  });
  ensureHook("PostToolUse", {
    matcher: ".*",
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude post-tool-use`, timeout: 10 }]
  });
  ensureHook("UserPromptSubmit", {
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude user-prompt-submit`, timeout: 10 }]
  });
  ensureHook("Stop", {
    hooks: [{ type: "command", command: `${nodeBin} ${repo}/bin/agy-peers.mjs hook claude stop`, timeout: 10 }]
  });

  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  ' "$CLAUDE_SETTINGS" "$NODE_BIN" "$REPO_DIR"
fi

# 8. Optional Antigravity-only /btw rule in SSOT ~/.claude/ANTIGRAVITY.md
if [[ $WITH_AGY_RULE -eq 1 ]]; then
  if [[ -f "$CLAUDE_AGY_MD" ]]; then
    cp "$CLAUDE_AGY_MD" "$CLAUDE_AGY_MD.bak.$STAMP"
  fi
  if ! grep -q "agy-peers" "$CLAUDE_AGY_MD" 2>/dev/null; then
    cat >> "$CLAUDE_AGY_MD" <<'RULE'

## Peer bus (`agy-peers`) in Side Question (`/btw`) tabs

Side Question (`/btw`) tabs are excluded from the `agy-peers` bus by default. When I explicitly ask a `/btw` tab to join or talk to another agent on the peer bus, call `bus_join` (via the `agy-peers` MCP tools) for that tab first, then use `list_peers` / `send_peer` / `reply_peer`. Call `bus_leave` if I ask to disconnect.
RULE
  fi
fi

echo ""
echo "Installation complete. Running doctor:"
"$CLI_LINK" doctor --json
