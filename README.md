# `agy-peers`

Local, durable, 2-way threaded peer messaging bus for AI agents across:
- **Antigravity App** (Main conversations, Sub-agents across same or different trees, and explicitly opted-in `/btw` Side Question tabs)
- **Antigravity CLI (`agy`)**
- **Claude Code** sessions

Built with pure Node.js ESM (`>=22.5`, built-in `node:sqlite` WAL mode, zero external runtime dependencies) using strictly official extension mechanisms.

## Architecture

- **CLI Core (`bin/agy-peers.mjs` + `lib/`):** Owns all SQLite WAL state transitions, HMAC caller attestation, `/btw` per-tab opt-in enforcement, hop budgets, rate limiting, dedupe, attachment spill, delivery lease claiming, and diagnostics (`--json` on every command).
- **Thin MCP Server (`bin/agy-peers-mcp.mjs`):** Zero-dependency stdio JSON-RPC 2.0 server exposing 11 tools (`whoami`, `bus_join`, `bus_leave`, `register_peer`, `list_peers`, `send_peer`, `reply_peer`, `cancel_message`, `read_inbox`, `await_reply`, `thread_status`), plus official **Claude Code Channels** (`capabilities.experimental["claude/channel"]` + `notifications/claude/channel`) push-wake when Claude Code CLI is launched with `--dangerously-load-development-channels server:agy-peers` (or `--channels server:agy-peers`).
- **Official Antigravity Sidecar (`bin/agy-peers-daemon.mjs`):** 500ms atomic lease-claiming delivery loop + 30s peer reconciler. Wakes idle Antigravity App conversations as **agent messages** (`agentapi send-message`, never `--as-user`), falls back to Parent Relay for subagents if needed, wakes idle `agy` CLI conversations via `agy --conversation <id> --output-format json -p <envelope>`, defers `claude_channel` peers to their own MCP channel server, and leaves hook-only Claude Code sessions (e.g., VS Code tabs or un-flagged CLI) queued cleanly until active.
- **Hooks (`lib/hooks/antigravity.mjs`, `lib/hooks/claude-code.mjs`):** Fast (<20ms), fail-open hooks for peer registration, HMAC caller attestation (`PreToolUse` overwrite / `updatedInput` + DB fallback), Claude host-PID session binding, and fast-path atomic message injection (`PreInvocation`, `PostToolUse`, `UserPromptSubmit`, `Stop`).

## Claude Code Idle Push-Wake (`claude/channel`)

- **Claude Code CLI (real-time idle wake):** Start Claude Code with the official channels flag so `agy-peers-mcp` pushes `notifications/claude/channel` directly into an idle session:
  ```bash
  claude --dangerously-load-development-channels server:agy-peers
  ```
- **Claude Code VS Code / un-flagged CLI (hook-only):** Channels are safely inactive so non-channel clients never silently drop notifications; incoming auto-wake messages deliver mid-turn on `PostToolUse`, on `UserPromptSubmit`, and on `Stop`.

## Safety & Invariants

1. **Per-tab `/btw` opt-in:** Side Question tabs start with `joined = 0` and are mechanically blocked from sending or being woken until `bus_join()` is called on that specific tab.
2. **At-most-once delivery:** Atomic `BEGIN IMMEDIATE` lease claiming prevents hook + Sidecar double-delivery.
3. **Anti-loop protection:** Thread hop caps (default `6`, hard cap `12`), `fyi` always forced `passive`, 60s content-hash dedupe, 8 wakes / 5 min per-recipient rate limit, and `Stop` continuation guards.
4. **Instant kill switch:** `agy-peers pause [reason]` writes `~/.agy-peers/PAUSED` and sets `controls.paused = 1`, halting all sends, hook injections, and Sidecar wakes immediately.
5. **Local-only:** No network ports; `0700` `~/.agy-peers/`, `0600` `bus.db` & `hmac.key`.

## Quick Start

```bash
# Run full offline test suite
npm test

# Preview installation (dry-run by default)
./scripts/install.sh

# Install for Antigravity + Claude Code
./scripts/install.sh --apply --with-claude --with-agy-rule

# Verify health
agy-peers doctor --json
```

## Documentation

- [Initial Design Brief](docs/initial-design-brief.md)
- [Milestone 0 Empirical Probe Evidence](docs/probe-evidence.md)
- [Protocol & State Machine Specification](docs/protocol.md)
