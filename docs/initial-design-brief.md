# Initial Design Brief (v1 Cold-Agent Prompt): `agy-peers` — Robust Cross-Conversation & Cross-Runtime Agent Messaging System

> Copy everything below the horizontal rule as the opening prompt for a fresh agent in a brand-new repository at `~/Developer/agy-peers`.

---

## Role & Mission

You are building a brand-new, standalone, production-quality local system — **`agy-peers`** (repository at `~/Developer/agy-peers`, CLI binary `agy-peers`) — that enables **real, reliable, 2-way threaded conversations between AI agents across different conversations, different agent types, and different runtimes on the same Mac**:

### Supported Surfaces & Agent Types in v1
1. **Antigravity App**
   - **Main agent** conversations (across different workspaces/tabs)
   - **Sub-agent** conversations (within the same tree *and* across different conversation trees)
   - **Side Question (`/btw`) tab** agents — with **explicit per-tab opt-in (`bus_join`)** so accidental cross-talk or unrequested wakes never happen
2. **Antigravity CLI (`agy`)**
   - Main agents & sub-agents *(note: upstream CLI `/btw` cards do not support follow-up turns by design; full 2-way `/btw` applies to Antigravity App Side Question tabs)*
3. **Claude Code Interop**
   - Independent Claude Code sessions (terminal, VS Code, headless harnesses) discovering, messaging, and exchanging 2-way threaded replies with Antigravity Main, Sub-agent, and `/btw` agents on the **exact same durable peer bus**

Think of this as an Antigravity-native, cross-runtime evolution of Claude Code’s official `ListAgents` + `SendMessage` (`v2.1.224+`), engineered with hard distributed-systems guarantees (atomic exactly-once delivery, anti-loop hop budgets, cryptographic caller attestation, and an instant kill switch).

---

## Locked Owner Decisions (Already Finalized — Do Not Re-Ask)

1. **v1 Scope:** Antigravity App + Antigravity CLI (`agy`) + Claude Code interop all in v1.
2. **Side Question (`/btw`) Opt-In Policy:** **Explicit per-tab opt-in via `bus_join`** (and opt-out via `bus_leave`). A `/btw` tab never sends messages and is never woken until the user explicitly tells it to join the bus.
3. **Idle Wake Presentation:** Waking an idle Antigravity conversation must show up as an **agent message** (`agentapi send-message <recipient_id> <content>`, **not** `--as-user` by default) so peer messages are visually distinct from human prompts.
4. **Repository Location:** Standalone repo at `~/Developer/agy-peers`, CLI symlinked to `~/.local/bin/agy-peers`.

---

## Non-Negotiable Constraints & Guardrails

### 1. Strict ToS & Ban-Safety Compliance (Zero Exceptions)
- **Antigravity (`https://antigravity.google/terms/`):**
  - Use **ONLY** Google Antigravity’s official, documented interfaces and extension mechanisms:
    - Official **Hooks** (`hooks.json`: `SessionStart`, `PreToolUse`, `PreInvocation`, `PostInvocation`, `Stop`)
    - Official **Sidecars** (`sidecar.json` + Antigravity-provided `agentapi` CLI)
    - Official **Local Conversations API** (`product.v1.ConversationService` over `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`)
    - Official **MCP** (`mcp_config.json`, stdio transport) and **Skills** (`SKILL.md`)
    - Official unmodified **`agy`** binary (`~/.gemini/bin/agy`)
  - **NEVER:**
    - Read, copy, parse, or forward Google/Antigravity or Anthropic OAuth tokens or Keychain secrets.
    - Patch or modify Antigravity or Claude binaries, or spoof ACP/client identity.
    - Probe undocumented internal APIs or inject directly into Antigravity’s internal SQLite conversation DBs.
    - Expose any TCP/HTTP listener on the network — everything is strictly local (`0600` SQLite WAL DB + local stdio MCP + local hooks + local Sidecar).
- **Claude Code Interop:**
  - Use **ONLY** official Claude Code extension mechanisms (stdio MCP + official Claude Code hooks `SessionStart`, `PreToolUse`, `UserPromptSubmit`, `Stop`). Never hijack undocumented internal Claude sockets or patch Claude binaries.

### 2. Engineering & Host Conventions (Mandatory on This Mac)
- **The CLI is the core; MCP, Hooks, Sidecar, and any UI are thin clients:**
  - All state transitions, routing decisions, lease locking, hop budgets, rate limits, HMAC signing/verification, peer classification, and diagnostics live in `lib/` and are exposed through `bin/agy-peers.mjs` with `--json` on every command.
  - A human at a terminal must be able to see and control everything an agent or UI can (`agy-peers peers`, `send`, `inbox`, `thread`, `pause`, `resume`, `doctor`, all `--json`).
- **Runtime & Dependencies:**
  - Verified on this Mac: `/usr/local/bin/node` **`v24.22.0`** with built-in **`node:sqlite`** (`DatabaseSync` supports WAL mode and transactions with zero native npm build dependencies!).
  - Use pure Node.js ESM (`"type": "module"`), zero external runtime dependencies if feasible (or minimal pure-JS dependencies only if truly justified), and built-in `node:test` + `node:assert/strict`.
- **Single Source of Truth (SSOT) on This Mac (`claude-ssot-guard`):**
  - `~/.claude/` is SSOT for shared global skills and shared global MCP servers, mirrored to Antigravity automatically by `claude-to-agy-sync`.
  - **NEVER** edit managed Antigravity mirrors (`~/.gemini/GEMINI.md`, `~/.gemini/config/plugins/claude-skills/`, `~/.gemini/config/plugins/claude-mcp/`, `~/.gemini/config/plugins/claude-agy-rules/`, `~/.gemini/config/plugins/claude-ssot-guard/`, `~/.gemini/config/plugins/claude-project-context/`).
  - **Clean installation targets (only install/enable live host configs AFTER Milestone 0–3 tests pass and the owner confirms):**
    - Standalone repo: `~/Developer/agy-peers`
    - CLI symlink: `~/.local/bin/agy-peers`
    - Antigravity-only hooks + Sidecar + plugin manifest: dedicated **unmanaged** Antigravity plugin folder `~/.gemini/config/plugins/agy-peers/` (separate from all `claude-*` sync plugins) + Sidecar entry enabled in `~/.gemini/config/config.json`.
    - Shared global skill (usable by both Claude Code and Antigravity): `~/.claude/skills/agy-peers/SKILL.md`.
    - Shared MCP server: `~/.claude.json` (or opt-in MCP template if the owner prefers opt-in per folder — confirm before modifying `~/.claude.json` or `~/.claude/settings.json`).
    - Antigravity-only rule allowing opted-in `/btw` tabs to call `bus_join` / `agy-peers`: `~/.claude/ANTIGRAVITY.md` (confirm before editing).
- **Never create Claude Artifacts** (no Artifact tool). Keep all docs/specs as normal Markdown files in `~/Developer/agy-peers/docs/`.

---

## Verified Empirical Facts on This Mac (Probed 2026-12-11)

Do **not** re-guess these — they were already verified directly on this host:

1. **Node & SQLite:** `/usr/local/bin/node` `v24.22.0`, `import("node:sqlite")` works out of the box.
2. **`agentapi` binary exists on all Antigravity surfaces:**
   - `~/.gemini/antigravity/bin/agentapi` (App)
   - `~/.gemini/antigravity-cli/bin/agentapi` (CLI)
   - `~/.gemini/antigravity-ide/bin/agentapi` (IDE)
   - Verified `agentapi --help`:
     - `agentapi get-conversation-metadata <conversation_id>`
     - `agentapi new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] [--profile=<profile>] <prompt>`
     - `agentapi send-message [--title=<title>] [--as-user [--model=<flash_lite|flash|pro|model_id>]] <recipient_id> <content>`
     - Verbatim help text: *"Send messages to another conversation or yourself, as an agent message or (with --as-user, only available to sidecars) as the user."*
3. **Antigravity Hooks (`https://antigravity.google/docs/hooks.md`):**
   - Events: `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`.
   - Common `stdin` fields on **all** hooks: `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `cwd`, `hookEventName` (plus `lastUserInput` on invocation/tool/stop hooks).
   - **`PreToolUse`** supports `"decision"` (`"allow" | "auto_approve" | "deny" | "ask" | "force_ask"`) AND **`"overwrite"`** (shallow top-level merge into `toolCall.args` before tool execution!).
   - **`SessionStart` / `PreInvocation` / `PostInvocation`** support `"injectSteps": [{ "systemMessage": { "systemMessage": "..." } }]`.
   - **`Stop`** receives `fullyIdle`, `continuationActive`, `terminationReason`, `executionNum` and supports `{ "decision": "continue", "reason": "..." }`.
   - **Live-verified:** `PreInvocation` hooks DO execute inside `/btw` Side Question tabs, and `/btw` tabs have their own distinct `conversationId`, `call_mcp_tool`, and `run_command`.
   - **Important hook caveat from docs:** Injected `systemMessage` steps persist in conversation history. Inject **only** when there is genuinely new content (never repeat static banners on every `PreInvocation`).
4. **Antigravity Sidecars (`https://antigravity.google/docs/sidecars.md`):**
   - Configured via `~/.gemini/config/sidecars/<id>/sidecar.json` or `~/.gemini/config/plugins/<plugin>/sidecars/<name>/sidecar.json` and enabled under `sidecars.<id>.enabled: true` in `~/.gemini/config/config.json`.
   - Antigravity manages lifecycle (`restart_policy: "always"`), automatically injects `agentapi` onto `PATH`, and sets `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.
5. **Local `ConversationService` (`Connect HTTP+JSON`):**
   - Available inside Antigravity shell contexts via `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` (`POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`, headers `Content-Type: application/json`, `Connect-Protocol-Version: 1`, `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`).
   - Methods: `CreateConversation`, `ListConversations`, `GetConversation` (returns `metadata.parentConversationId`, `metadata.rootConversationId`, `annotations.title`, `state.runState`: `RUN_STATE_IDLE | RUN_STATE_RUNNING | RUN_STATE_CANCELLING`), `UpdateConversation`, `DeleteConversation`.
6. **Antigravity CLI (`agy`):** `~/.gemini/bin/agy` (`v1.5.29`), supports `agy -p --conversation <id>`, `agy acp`, `agy mcp`, and `~/.gemini/config/hooks.json`.

---

## Milestone 0 — Mandatory Live Probes (Run First, Before Production Code!)

Do **not** assume undocumented edge cases. Before building Milestones 1–3, write small, isolated probe scripts under `probes/` and record **every measured result** in `docs/probe-evidence.md`:

1. **Probe 0.1 — `agentapi send-message` matrix (without `--as-user`, i.e., agent-message mode):**
   - Test sending from a test Sidecar (and directly from an Antigravity agent shell if `ANTIGRAVITY_LS_ADDRESS` is set) to:
     - **(a) Idle Antigravity App Main conversation:** Does `agentapi send-message --title="..." <main_id> "..."` wake it and run a turn as an agent message? What is stdout/stderr/exit code?
     - **(b) Running Antigravity App Main conversation:** Does `agentapi send-message` queue cleanly or interrupt?
     - **(c) Idle Antigravity Sub-agent conversation** (same tree AND *different* conversation tree): Does `agentapi send-message <subagent_id> "..."` wake it directly, or return an error? *(If rejected across trees, our Parent Relay fallback activates automatically.)*
     - **(d) Idle Antigravity App Side Question (`/btw`) tab:** Does `agentapi send-message <btw_id> "..."` wake the Side Question tab in-place and render cleanly in the side panel?
     - **(e) Antigravity CLI (`agy`) conversation:** Does `agentapi send-message <cli_conv_id>` reach an `agy` CLI session (or only the App LS)? If CLI LS is separate or absent when idle, verify exact behavior of `agy -p --conversation <id> --output-format json "<envelope>"` as the CLI wake adapter.
   - *(Only if Probe 0.1 proves `agentapi send-message` without `--as-user` does NOT wake a specific idle surface, document why and verify `--as-user` as an explicit fallback option — never silently switch without documenting evidence.)*
2. **Probe 0.2 — Sub-agent & `/btw` Hook Execution + Classification:**
   - Verify whether `SessionStart`, `PreToolUse`, `PreInvocation`, and `Stop` fire on:
     - Antigravity App Main conversation
     - Antigravity spawned Sub-agent (`self` and a custom `.agents/agents/*.md` sub-agent)
     - Antigravity App `/btw` Side Question tab
     - Antigravity CLI (`agy`) conversation
   - Verify the exact deterministic rule to classify `agent_type` (`main` | `subagent` | `side_question`) from `ConversationService/GetConversation` (`parentConversationId`, `rootConversationId`) + first lines of `transcriptPath` (detecting `<side_question>` vs subagent prompt vs top-level main).
3. **Probe 0.3 — `PreToolUse overwrite` with Eager vs Lazy MCP Tools:**
   - Verify whether `PreToolUse` `"overwrite"` merges cleanly into top-level args on `"eager": true` MCP tools (`mcp_agy-peers_*`) vs lazy `call_mcp_tool` (where tool args are nested under `Arguments`).
   - Also check the notice Antigravity prepends when `overwrite` modifies args (docs note *"a notice naming the changed keys is prepended to the tool result"*) — ensure it is tiny and harmless (e.g., a single key `_attest`).
4. **Probe 0.4 — Claude Code Hook & Caller Attestation Check:**
   - Check the locally installed `~/.local/bin/claude` hook contract (`SessionStart`, `PreToolUse`, `UserPromptSubmit`, `Stop`): exact stdin JSON fields (`session_id`, `transcript_path`, `cwd`, `tool_name`, `tool_input`) and whether Claude Code `PreToolUse` supports `updatedInput` (or if we use a short-lived `(session_id, tool_use_id)` attestation row written by `PreToolUse` into SQLite and verified by the MCP server!).
   - Verify how Claude Code `Stop` / `UserPromptSubmit` hooks inject unread peer messages cleanly.
5. **Probe 0.5 — `agentapi get-conversation-metadata` & Sidecar Environment:**
   - Inspect exact JSON output of `agentapi get-conversation-metadata <id>` and what env vars (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `PATH`, etc.) a running Antigravity Sidecar inherits.

---

## Core Architecture & Repository Layout (`~/Developer/agy-peers`)

```text
~/Developer/agy-peers/
├── package.json                     # "type": "module", Node >= 22, bin: agy-peers, agy-peers-mcp
├── README.md                        # Operator & architecture guide
├── docs/
│   ├── probe-evidence.md            # Exact Milestone 0 measurements & wire captures
│   └── protocol.md                  # Envelope schema, delivery state machine, safety invariants
├── bin/
│   ├── agy-peers.mjs                # Core CLI (all commands support --json)
│   ├── agy-peers-mcp.mjs            # Thin stdio MCP server wrapping lib/
│   └── agy-peers-daemon.mjs         # Official Antigravity Sidecar delivery & reconciler daemon
├── lib/
│   ├── config.mjs                   # Paths (~/.agy-peers/), defaults, env overrides, PAUSED flag
│   ├── db.mjs                       # node:sqlite WAL schema, migrations, atomic BEGIN IMMEDIATE txns
│   ├── auth.mjs                     # Local 0600 HMAC-SHA256 caller attestation (sign/verify, TTL)
│   ├── classify.mjs                 # Pure classification: runtime + agent_type (main|subagent|side_question)
│   ├── peers.mjs                    # Register, heartbeat, alias resolution, bus_join / bus_leave, list
│   ├── bus.mjs                      # Send, reply, read_inbox, await_reply, hop budgets, rate limits, dedupe
│   ├── delivery.mjs                 # Atomic claim/release, grace-window router, backoff, dead-letter, Parent Relay
│   ├── adapters/
│   │   ├── antigravity-app.mjs      # agentapi send-message + ConversationService HTTP+JSON client
│   │   ├── antigravity-cli.mjs      # agy CLI wake adapter (informed by Probe 0.1e)
│   │   └── claude-code.mjs          # Claude Code hook-delivery + pull-on-turn adapter
│   ├── hooks/
│   │   ├── antigravity.mjs          # Handlers: session-start, pre-tool-use, pre-invocation, stop
│   │   └── claude-code.mjs          # Handlers: session-start, pre-tool-use, user-prompt-submit, stop
│   ├── envelope.mjs                 # Deterministic <peer_message> formatting, size cap + attachment spill
│   ├── doctor.mjs                   # Passive + live diagnostics (binary paths, DB health, hooks, sidecar, pauses)
│   └── mcp-server.mjs               # Zero-dep JSON-RPC 2.0 stdio MCP server exposing thin tools
├── plugin/                          # Installable Antigravity plugin template (hooks.json, sidecar.json, plugin.json)
│   ├── plugin.json
│   ├── hooks.json
│   ├── mcp_config.json
│   └── sidecars/delivery/sidecar.json
├── skill/
│   └── SKILL.md                     # Cross-harness skill (etiquette, bus_join for /btw, anti-loop rules)
├── scripts/
│   ├── install.sh                   # Safe, idempotent installer (never touches managed claude-* mirrors; --dry-run)
│   └── uninstall.sh                 # Clean removal leaving user data intact unless --purge
├── probes/                          # Milestone 0 standalone live probes (never run in automated tests)
└── tests/
    ├── fixtures/                    # Fake agentapi, fake ConversationService HTTP server, fake agy
    ├── db.test.mjs
    ├── auth.test.mjs
    ├── bus.test.mjs                 # Hop caps, rate limits, dedupe, /btw opt-in enforcement, pause switch
    ├── delivery.test.mjs            # Concurrent hook vs sidecar claim races, backoff, Parent Relay, dead-letter
    ├── hooks-agy.test.mjs           # Antigravity hook stdin/stdout contracts + overwrite attestation
    ├── hooks-claude.test.mjs        # Claude Code hook stdin/stdout contracts
    ├── mcp.test.mjs                 # Full stdio MCP protocol E2E
    └── cli.test.mjs                 # CLI + --json parity
```

---

## Detailed Protocol & Data Model

### 1. SQLite WAL Schema (`~/.agy-peers/bus.db`, mode `0600`)

1. **`peers`**:
   - `peer_id TEXT PRIMARY KEY` — canonical ID: `<runtime>:<native_id>` (e.g., `agy-app:<uuid>`, `agy-cli:<uuid>`, `claude:<session_id>`)
   - `native_id TEXT NOT NULL` — raw `conversationId` / `session_id`
   - `runtime TEXT NOT NULL` — `'agy-app' | 'agy-cli' | 'claude'`
   - `agent_type TEXT NOT NULL` — `'main' | 'subagent' | 'side_question'`
   - `parent_peer_id TEXT` — nullable (for sub-agents & `/btw` tabs; powers Parent Relay & UI grouping)
   - `root_peer_id TEXT` — nullable
   - `alias TEXT UNIQUE` — human-friendly handle (e.g., `worker-a`, `worker-a-btw-1`, `proxy-worker-1`)
   - `title TEXT`, `purpose TEXT`, `cwd TEXT`, `workspace_paths TEXT` (JSON), `model TEXT`
   - `joined INTEGER NOT NULL` — **`1` by default for `main` & MCP-enabled `subagent`; `0` by default for `side_question` (`/btw`) until `bus_join` is called!**
   - `run_state TEXT NOT NULL` — `'running' | 'idle' | 'dead'`
   - `wake_capability TEXT NOT NULL` — `'agentapi' | 'parent_relay' | 'cli_resume' | 'hook_only'`
   - `last_heartbeat_at INTEGER NOT NULL`, `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`

2. **`threads`**:
   - `thread_id TEXT PRIMARY KEY` (short ULID/UUID)
   - `subject TEXT`
   - `created_by TEXT NOT NULL`
   - `max_hops INTEGER NOT NULL DEFAULT 6` (hard cap `12` unless explicitly extended by human CLI)
   - `hop_count INTEGER NOT NULL DEFAULT 0`
   - `status TEXT NOT NULL DEFAULT 'open'` (`'open' | 'paused' | 'budget_exhausted' | 'closed'`)
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`

3. **`messages`**:
   - `msg_id TEXT PRIMARY KEY`
   - `thread_id TEXT NOT NULL`
   - `reply_to TEXT` (nullable `msg_id`)
   - `from_peer_id TEXT NOT NULL`
   - `to_peer_id TEXT NOT NULL`
   - `kind TEXT NOT NULL` (`'request' | 'reply' | 'fyi'`)
   - `wake_policy TEXT NOT NULL` (`'auto' | 'passive'`) — **`fyi` ALWAYS forces `'passive'`**
   - `body TEXT NOT NULL` (capped at 8 KB inline; longer bodies written to `~/.agy-peers/attachments/<msg_id>.md` with path pointer)
   - `content_hash TEXT NOT NULL` (SHA-256 of `from+to+thread+body` for 60s dedupe)
   - `delivery_state TEXT NOT NULL` (`'queued' | 'claiming' | 'delivered_hook' | 'delivered_agentapi' | 'delivered_relay' | 'delivered_cli' | 'acked' | 'dead_letter'`)
   - `claim_owner TEXT`, `claim_expires_at INTEGER`
   - `attempts INTEGER NOT NULL DEFAULT 0`, `next_attempt_at INTEGER NOT NULL DEFAULT 0`
   - `last_error TEXT`
   - `created_at INTEGER NOT NULL`, `delivered_at INTEGER`, `acked_at INTEGER`

4. **`controls`**:
   - Key/value table: `paused` (`'0' | '1'`), `pause_reason`, per-peer mute lists, rate-limit counters.

5. **`attestations`** *(for Claude Code / fallback hook attestation)*:
   - Short-lived (30s TTL) rows written by `PreToolUse` (`token`, `peer_id`, `tool_name`, `expires_at`, `used`) when a host’s `PreToolUse` cannot use `overwrite` directly.

---

### 2. Explicit Per-Tab Opt-In Rules for `/btw` Side Question Tabs

Enforce these **mechanically in `lib/bus.mjs` and `lib/delivery.mjs`** (not merely as prompt suggestions):
- When a `/btw` tab is detected (`agent_type === 'side_question'`):
  - `SessionStart` / `PreInvocation` registers it with **`joined = 0`**.
  - **Outbound gate:** Calling `send_peer` or `reply_peer` while `joined === 0` is **hard-refused** with `{ ok: false, error: "not_joined", hint: "This Side Question tab has not opted into the peer bus. Ask the user or call bus_join() first." }`.
  - **Inbound gate:** Sending to a `/btw` tab whose `joined === 0` is **hard-refused** with `{ ok: false, error: "recipient_not_joined" }`. Neither hooks nor the Sidecar will ever inject messages into or wake an unjoined `/btw` tab.
  - **Discovery gate:** `list_peers` hides unjoined `/btw` tabs by default (pass `include_unjoined: true` to see them marked `joined: false`).
  - **Opt-in (`bus_join(alias?, purpose?)`):** Sets `joined = 1` for **only that specific `conversationId`** (never global!). Immediately enables full 2-way sending, hook injection, and Sidecar agent-message wakeups for that tab.
  - **Opt-out (`bus_leave()`):** Sets `joined = 0` immediately and pauses any pending wakes to that tab.

---

### 3. Exactly-Once Delivery & Anti-Loop State Machine

#### Atomic Delivery Coordination (Hooks vs. Sidecar)
1. **When `send_peer` / `reply_peer` enqueues a message:**
   - Validates caller attestation (`_attest` HMAC or `attestations` row).
   - Validates global `paused == 0`, sender `joined == 1`, recipient `joined == 1`, recipient `run_state != 'dead'`.
   - Checks 60s content-hash dedupe (returns existing `msg_id` idempotently instead of duplicating).
   - Checks thread `status == 'open'` and `hop_count < max_hops` (for `kind !== 'fyi'`); atomically increments `hop_count` (sets `status = 'budget_exhausted'` when cap hit and refuses wake).
   - Checks recipient wake rate limit (default: max `8` wakes per rolling `5 min`).
   - Inserts message with `delivery_state = 'queued'`.

2. **Fast-Path Hook Delivery (Recipient is `RUNNING`):**
   - On **`PreInvocation`** (Antigravity) / **`UserPromptSubmit` or `PreToolUse`** (Claude Code):
     - Updates peer `last_heartbeat_at = now`, `run_state = 'running'`.
     - If `joined == 1` and not globally paused: inside `BEGIN IMMEDIATE`, atomically claims all `queued` messages for `peer_id` → `delivery_state = 'delivered_hook'`, `delivered_at = now`, and injects formatted `<peer_message>` step(s) once.
   - On **`Stop`** (when `fullyIdle === true` and `!continuationActive` and `terminationReason === 'NO_TOOL_CALL'`):
     - If any `queued` message with `wake_policy === 'auto'` exists for `peer_id`, atomically claims it → `delivered_hook` and returns `{ "decision": "continue", "reason": "<peer_message>" }` (Antigravity) / Claude Code equivalent.
     - **Loop safeguard:** Never returns `continue` when `continuationActive === true`, when paused, or when only `fyi` messages remain.

3. **Sidecar Idle Wake Delivery (`bin/agy-peers-daemon.mjs`):**
   - Polls `bus.db` every `500 ms` (lightweight indexed query on `delivery_state = 'queued' AND wake_policy = 'auto' AND next_attempt_at <= now`).
   - Checks `~/.agy-peers/PAUSED` and `controls.paused` first.
   - For each candidate message:
     - Refreshes recipient `run_state` (via `ConversationService/GetConversation` when available, else recent heartbeat).
     - **3-second running grace window:** If recipient is `running` and `now - msg.created_at < 3000`, skip this tick so the recipient’s hook claims it cleanly with zero interruption.
     - Otherwise, inside `BEGIN IMMEDIATE`, atomically transitions `queued → claiming` with `claim_owner = daemonPid`, `claim_expires_at = now + 30_000`, `attempts = attempts + 1`.
     - Dispatches via target runtime’s adapter:
       - **`agy-app` (Main / joined `/btw` / Sub-agent if supported by Probe 0.1):**
         Runs `agentapi send-message --title="[agy-peers] From @<from_alias>" <native_id> "<formatted envelope>"` (**agent message mode**, no `--as-user`).
       - **Sub-agent Parent Relay fallback** (if Probe 0.1 shows `agentapi` rejects cross-tree child IDs):
         Marks attempt as relay, sends a compact relay envelope to `parent_peer_id` instructing it to call native `send_message(Recipient=<child_native_id>, Message=<envelope>)` and `ack` once forwarded.
       - **`agy-cli`:** Uses the verified Probe 0.1e wake mechanism (or `hook_only` if CLI session is attached to an active terminal that only pulls via hooks).
       - **`claude` (Claude Code):** If session is running, Claude’s hooks deliver immediately; if idle and no official non-intrusive wake exists, marks `delivery_state = 'queued'` with `wake_capability = 'hook_only'`, returns `{ delivery: "queued_until_active" }` to sender, and optionally emits a local macOS notification so the user knows a peer message is waiting for that Claude tab.
     - On success: transitions `claiming → delivered_agentapi` (or `delivered_relay` / `delivered_cli`), `delivered_at = now`.
     - On transient failure: transitions `claiming → queued` with exponential backoff (`2s`, `8s`, `30s`); after `3` failed attempts → `dead_letter`, and enqueues a `fyi` failure receipt back to `from_peer_id`.
   - **Lease Sweeper:** Any row stuck in `claiming` past `claim_expires_at` (e.g., daemon crashed mid-call) is safely reclaimed or dead-lettered.

4. **Formatted Message Envelope (`lib/envelope.mjs`):**
   ```text
   <peer_message
     msg_id="msg_01..."
     thread_id="thr_01..."
     from="@worker-a"
     from_id="agy-app:0000..."
     from_type="main"
     kind="request"
     hops="1/6"
     expect_reply="true">
   [message body here]
   </peer_message>
   To reply: call reply_peer(msg_id="msg_01...", message="...").
   Do NOT send a "thanks" or acknowledgment reply unless new information or action is needed (use kind="fyi" if no wake is required).
   ```

---

## MCP Tool Surface (`bin/agy-peers-mcp.mjs`, `"eager": true`)

All tools are thin wrappers over `lib/` and require verified caller identity (auto-stamped by `PreToolUse`):

| Tool | Purpose |
|---|---|
| `whoami` | Returns caller’s `peer_id`, `@alias`, `runtime`, `agent_type`, `joined` status, unread count, and bus pause state |
| `bus_join` | Opts this conversation into the peer bus (required for `/btw` tabs; optional alias & short `purpose` description) |
| `bus_leave` | Opts this conversation out of the peer bus (stops all outbound sends & inbound wakes) |
| `register_peer` | Updates this conversation’s friendly `@alias` and/or short `purpose` |
| `list_peers` | Lists active & recent peers across Antigravity App, `agy` CLI, and Claude Code (`@alias`, `runtime`, `agent_type`, `run_state`, `joined`, `cwd`, `title`, `peer_id`, `parent_peer_id`) |
| `send_peer` | Sends a message (`to`: `@alias` or `peer_id`, `message`, `kind`: `"request" \| "reply" \| "fyi"`, optional `thread_id`, `reply_to`, `max_hops`) → returns `{ msg_id, thread_id, delivery_plan, hops }` |
| `reply_peer` | Shorthand for replying to a specific `msg_id` (`kind: "reply"` by default, `expect_reply: false`) |
| `read_inbox` | Reads unread or thread messages for this peer (with optional `ack: true`) |
| `await_reply` | Bounded synchronous wait (`msg_id` or `thread_id`, `timeout_seconds` default `45`, max `240`) for fast in-turn Q&A; returns `{ status: "replied", message }` or cleanly returns `{ status: "pending_async" }` on timeout so the agent can go idle and be woken later |
| `thread_status` | Shows thread messages, hop count, delivery states, and supports `close: true` |

### CLI Parity (`bin/agy-peers.mjs`, every command supports `--json`)
- `agy-peers init` — initializes `~/.agy-peers/` (`0700`), `bus.db` (`0600`), `hmac.key` (`0600`)
- `agy-peers doctor` — passive + live checks: Node/SQLite, `agentapi` paths, `agy`, `claude`, hooks config, sidecar status, DB integrity, pause state, dead-letter count
- `agy-peers peers [--all] [--runtime ...] [--type ...]`
- `agy-peers join <peer_id> [--alias ...] [--purpose ...]` / `agy-peers leave <peer_id>`
- `agy-peers send <to> <message> [--from <peer_id>] [--kind request|reply|fyi] [--thread ...] [--reply-to ...]`
- `agy-peers inbox <peer_id> [--unread] [--ack]`
- `agy-peers thread list | show <id> | extend <id> <+n> | close <id>`
- `agy-peers pause [reason]` / `agy-peers resume`
- `agy-peers daemon` — runs the Sidecar delivery & reconciler loop
- `agy-peers hook agy <event>` / `agy-peers hook claude <event>` — hook entrypoints

---

## Phased Build & Verification Plan

### Phase 0 — Live Probes (`probes/` + `docs/probe-evidence.md`)
- Execute Probes 0.1–0.5 against real local Antigravity App, `agy` CLI, and `claude` using disposable test conversations.
- Record verbatim JSON payloads, exit codes, and any platform quirks in `docs/probe-evidence.md`.
- If any assumption in this prompt differs from measured reality (e.g., `agentapi` behavior on `/btw` or subagents, or `PreToolUse overwrite` nesting), adapt the design immediately and document the evidence clearly.

### Phase 1 — CLI Core, SQLite Broker & Security (`lib/db.mjs`, `lib/auth.mjs`, `lib/peers.mjs`, `lib/bus.mjs`, `bin/agy-peers.mjs`)
- Implement schema, atomic transactions, HMAC caller attestation, `/btw` `bus_join` enforcement, hop budgets, rate limits, content-hash dedupe, attachment spill, kill switch, and full CLI with `--json`.
- Write and pass `tests/db.test.mjs`, `tests/auth.test.mjs`, `tests/bus.test.mjs`, `tests/cli.test.mjs`.

### Phase 2 — Delivery Engine, Runtime Adapters & Hooks (`lib/delivery.mjs`, `lib/adapters/*`, `lib/hooks/*`, `bin/agy-peers-daemon.mjs`)
- Implement atomic lease claiming, 3s running grace window, `agentapi` adapter (agent-message mode), Parent Relay fallback, `agy` CLI adapter, Claude Code hook adapter, dead-lettering, and 30s peer reconciler.
- Implement Antigravity hooks (`session-start`, `pre-tool-use`, `pre-invocation`, `stop`) and Claude Code hooks (`session-start`, `pre-tool-use`, `user-prompt-submit`, `stop`) — every hook must execute in <30 ms and **fail open** on unexpected bus errors so ordinary user work is never blocked.
- Write and pass `tests/delivery.test.mjs` (including simulated concurrent hook + daemon claim races!), `tests/hooks-agy.test.mjs`, `tests/hooks-claude.test.mjs`.

### Phase 3 — Thin MCP Server, Skill & Safe Installer (`lib/mcp-server.mjs`, `bin/agy-peers-mcp.mjs`, `plugin/`, `skill/SKILL.md`, `scripts/install.sh`)
- Implement zero-dep stdio JSON-RPC 2.0 MCP server with all 10 tools (`"eager": true`) and strict HMAC caller verification.
- Write `skill/SKILL.md` with clear, concise usage & etiquette rules (explicit `bus_join` for `/btw`, `request`/`reply`/`fyi` discipline, no "thanks!" wakes).
- Write `scripts/install.sh` (`--dry-run` default preview, never touches managed `claude-*` sync mirrors, prints exact files to be installed/updated and asks confirmation before modifying `~/.claude.json`, `~/.claude/settings.json`, `~/.claude/ANTIGRAVITY.md`, or `~/.gemini/config/config.json`).
- Write and pass `tests/mcp.test.mjs` + full suite (`node --test tests/*.test.mjs`).

### Phase 4 — Live End-to-End Smoke Verification (On Owner Approval)
1. Install plugin + CLI + hooks + Sidecar cleanly and run `agy-peers doctor`.
2. Verify all 4 real live scenarios end-to-end:
   - **Main A ↔ Main B** (Antigravity App, 2-way threaded Q&A, waking an idle Main B as an agent message).
   - **Main A ↔ Sub-agent B1** (across different trees, direct or via Parent Relay).
   - **Main A ↔ `/btw` Side Question tab** (verify unjoined `/btw` is blocked; after explicit `bus_join`, verify real 2-way conversation in the Side Question tab while repo stays read-only).
   - **Claude Code session ↔ Antigravity Main** (2-way message exchange on the shared bus).
3. Verify kill switch (`agy-peers pause`), hop cap (`max_hops` exhaustion), and zero double-delivery under concurrent hook + Sidecar activity.

---

## Success Criteria (Definition of Done)

- [ ] `docs/probe-evidence.md` contains real verified measurements for all Milestone 0 probes.
- [ ] `node --test tests/*.test.mjs` passes 100% offline with zero flaky tests and zero network calls.
- [ ] `agy-peers doctor --json` passes with clean status on this Mac.
- [ ] Unjoined `/btw` tabs are mechanically blocked from sending or being woken; `bus_join()` opts in that single tab cleanly.
- [ ] Idle Antigravity wakes arrive as **agent messages** (never silently masquerading as human input).
- [ ] Concurrent hook + Sidecar delivery delivers every `msg_id` **at most once** (verified by automated race test).
- [ ] Hop budget + `fyi` passive policy + `agy-peers pause` kill switch make infinite ping-pong loops mechanically impossible.
- [ ] Zero ToS violations, zero token reads, zero modifications to managed `claude-to-agy-sync` mirror directories.
