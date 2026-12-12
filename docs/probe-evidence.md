# Milestone 0 — Empirical Probe Evidence (`agy-peers`)

**Host:** macOS (Apple Silicon), Node.js `/usr/local/bin/node` `v24.22.0` (`node:sqlite` built-in)
**Probed on:** 2026-12-12
**Binaries verified:**
- Antigravity App `agentapi`: `~/.gemini/antigravity/bin/agentapi` (wrapper executing `/Applications/Antigravity.app/Contents/Resources/bin/language_server agentapi "$@"`)
- Antigravity CLI `agentapi`: `~/.gemini/antigravity-cli/bin/agentapi`
- Antigravity IDE `agentapi`: `~/.gemini/antigravity-ide/bin/agentapi`
- Antigravity CLI `agy`: `~/.gemini/bin/agy` (`v1.5.29` — note: NOT on default non-interactive zsh `PATH`, so `agy-peers` must resolve `~/.gemini/bin/agy` explicitly)
- Claude Code `claude`: `~/.local/bin/claude` (`v2.1.345`)
- Language Server version observed: `ANTIGRAVITY_LS_VERSION=hub-2.39.0`

All disposable conversations created during probing were deleted via `ConversationService/DeleteConversation` (status 200) and probe subagents were terminated immediately after capture. Conversation/session UUIDs below are anonymized.

---

## Probe 0.1 — `agentapi send-message` Matrix (Agent-Message Mode, No `--as-user`)

### 0.1a — Empty vs. Initialized Idle Antigravity App Main Conversation
- **Scripts:** `probes/probe-01-agentapi.mjs`, `probes/probe-01-initialized-main.mjs`
- **Finding 1 (Empty 0-turn conversation):**
  - Created via `ConversationService/CreateConversation` without `prompt` (`id: <conv-empty>`, `runState: RUN_STATE_IDLE`).
  - `agentapi send-message --title="[agy-peers probe] From main" <id> "..."` exited `0` with:
    ```json
    {"response":{"sendMessage":{"recipientId":"<conv-empty>","content":"..."}}}
    ```
  - However, the empty 0-turn conversation remained `RUN_STATE_IDLE` after 8s and produced no transcript.
- **Finding 2 (Initialized idle Main conversation, ≥1 completed turn):**
  - Created via `CreateConversation` with initial prompt (`id: <conv-main-a>`), completed turn 1 (`runState: RUN_STATE_IDLE`, 3 transcript steps).
  - Called `agentapi send-message --title="[agy-peers] From @probe" <id> "Reply with only: WAKE_AGENT_MSG_OK"` (**without `--as-user`**).
  - **Result:** Exit `0`. Conversation **immediately woke** (`RUN_STATE_IDLE → RUN_STATE_RUNNING → RUN_STATE_IDLE` in **1,065 ms**).
  - Delivered step in `transcript.jsonl`:
    ```json
    {"step_index":3,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T17:53:38Z sender=<conv-self> priority=MESSAGE_PRIORITY_HIGH content=Reply with only: WAKE_AGENT_MSG_OK\n</SYSTEM_MESSAGE>"}
    ```
  - Model response (step 4): `"WAKE_AGENT_MSG_OK"`.
  - **Verified:** Arrives as a `SYSTEM_MESSAGE` (`source: "SYSTEM"`), visually distinct from human prompts (`USER_EXPLICIT`), with zero need for `--as-user`.
  - Calling `--as-user` from a non-sidecar agent shell exits `1`:
    ```json
    {"response":{},"error":"--as-user can only be used by a sidecar, such as a scheduled automation"}
    ```

### 0.1b — Running Antigravity App Main Conversation
- **Script:** `probes/probe-01-initialized-main.mjs`
- **Setup:** Sent a kickoff turn running `sleep 5 && echo SLEPT_5`; waited until `GetConversation` returned `RUN_STATE_RUNNING`, then waited 1.2s and invoked `agentapi send-message --title="[agy-peers] MidRun" <id> "Second message sent while running. Reply MIDRUN_RECEIVED."`.
- **Result:** Exit `0`. **Queued cleanly without interrupting** the active `run_command`.
- **Transcript sequence verified:**
  - Step 6: `run_command("sleep 5 && echo SLEPT_5")`
  - Step 7: `Command exited with code 0. SLEPT_5`
  - Step 8: `SYSTEM_MESSAGE` containing the mid-run `agentapi` message
  - Step 9: Model replied `KICKOFF_DONE\nMIDRUN_RECEIVED`
- **Design implication:** Even if the 3s running grace window expires while a recipient is running a long tool call, `agentapi send-message` will NOT interrupt or corrupt the running tool call.

### 0.1c — Idle Antigravity Sub-agent (Same-Tree AND Cross-Tree)
- **Script:** `probes/probe-01c-subagent.mjs`
- **Same-tree subagent (`<conv-sub-1>`, `parentConversationId = rootConversationId = <conv-self>`):**
  - `agentapi send-message` exited `0`, transitioned `RUN_STATE_IDLE → RUN_STATE_RUNNING → RUN_STATE_IDLE` in **2,821 ms**.
  - Subagent ran a turn and replied `SAME_TREE_WAKE_OK`.
- **Cross-tree subagent (`<conv-sub-b1>`, spawned under separate disposable Main B `<conv-main-b>`):**
  - `agentapi send-message` sent from our completely separate root conversation (`<conv-self>`) exited `0`, transitioned `RUN_STATE_IDLE → RUN_STATE_RUNNING → RUN_STATE_IDLE` in **2,819 ms**.
  - Cross-tree subagent woke directly and replied `CROSS_TREE_WAKE_OK`!
- **Design implication:** Direct `agentapi` wake works for BOTH same-tree and cross-tree subagents! We still retain **Parent Relay** in `lib/delivery.mjs` as a clean automatic fallback if direct `agentapi` fails or a subagent lacks direct delivery capability.

### 0.1d — Antigravity App Side Question (`/btw`) Tab (Live-Verified 2026-12-12)
- Verified against a live Antigravity App `/btw` Side Question tab (`<conv-btw>`):
  - **`ConversationService/GetConversation` returns HTTP 404 with an explicit trajectory type tag:**
    ```json
    {"code":"not_found","message":"not_found: conversation <conv-btw> not found: trajectory <conv-btw> has type CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION: trajectory is not a conversation"}
    ```
  - **`agentapi get-conversation-metadata` succeeds (exit `0`)** with `parentConversationId: ""`, `rootConversationId: self`, `nestingDepth: 0`, `subagentSpec: null`.
  - **Transcript line 1 invariant:** Both `transcript.jsonl` and `transcript_full.jsonl` begin at the parent conversation's forked step index (`step_index: 199 > 0`), whereas top-level `main` conversations and subagents always start at `step_index: 0`.
  - **Live wake verified:** `agentapi send-message` (agent-message mode, no `--as-user`) woke the idle `/btw` tab in-place in **356 ms** as a `SYSTEM_MESSAGE` (`source: "SYSTEM"`).
  - **Design adaptations applied:**
    1. `getConversation()` treats `CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION` as `{ ok: true, found: true, isSideQuestion: true, runState: null }` so neither `reconcilePeers()` nor `deliverAgentApi()` ever marks a live `/btw` tab `dead`.
    2. `detectAgentType()` classifies as `side_question` (`joined = 0` default) on `isSideQuestion === true`, first JSONL line `step_index > 0`, or explicit `<side_question>` markers; `SessionStart` also checks `GetConversation` if `transcript.jsonl` has not been flushed to disk yet.

### 0.1e — Antigravity CLI (`agy`)
- **Script:** `probes/probe-01e-cli.mjs`
- **Critical CLI flag finding:** In `agy v1.5.29` (Go `flag` parser), `-p` takes the prompt as its immediate value (`--conversation <id> --output-format json -p "<prompt>"` or `-p=<prompt>`). Putting flags *after* `-p` causes `-p` to consume the flag name as the prompt and exit `2`.
- **Critical App vs. CLI LS isolation finding:**
  - Created CLI conversation `<conv-cli>` via `agy --model "Gemini 4 Hydrogen (Low)" --output-format json -p "Reply with exactly: CLI_TURN_1"` → exit `0`, `status: "SUCCESS"`, `response: "CLI_TURN_1\n"`.
  - App `agentapi get-conversation-metadata <conv-cli>` returned **exit `1`**:
    `rpc error: code = NotFound desc = not_found: trajectory not found: <conv-cli>`
  - **CRITICAL:** App `agentapi send-message <conv-cli>` returned **exit `0` silently** even though the trajectory does not exist in App LS!
  - Standalone CLI `agentapi` without `ANTIGRAVITY_LS_ADDRESS` returned exit `1`: `{"error": "ANTIGRAVITY_LS_ADDRESS is not set"}`.
  - Resuming via `agy --conversation <conv-cli> --output-format json -p "..."` (with App `ANTIGRAVITY_*` env vars stripped) returned **exit `0`**, `num_turns: 2`, `response: "PREV=CLI_TURN_1 NOW=CLI_TURN_2\n"` — proving full state-preserving CLI conversation wake!
- **Design implications:**
  1. `antigravity-app.mjs` MUST verify existence on App LS via `ConversationService/GetConversation` before sending via `agentapi`, so it NEVER reports false-positive delivery for unknown/CLI IDs.
  2. `antigravity-cli.mjs` MUST wake idle `agy-cli` peers via `agy --conversation <id> --output-format json -p <envelope>` (with App `ANTIGRAVITY_*` env vars stripped, and `cwd` set to the peer's recorded `cwd`).

---

## Probe 0.2 — Hook Execution & Deterministic `agent_type` Classification

- **Hook execution verified:**
  - `SessionStart`, `PreInvocation`, `PreToolUse`, and `Stop` all fired cleanly in `probes/probe-03-hooks-mcp.mjs`.
  - Verified on Antigravity App subagent (`<conv-sub-1>`): `SessionStart` hook fired and injected step 0 (`source: "SYSTEM_SDK"`), and `kindEnablement` in `agentapi get-conversation-metadata` showed `{ hooks: true, mcp: true, plugin: true, rule: true, skill: true }`.
- **Exact Antigravity hook stdin fields captured verbatim:**
  - Common on all events: `conversationId`, `rootConversationId`, `cwd`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`.
  - `PreInvocation`: adds `invocationNum`, `initialNumSteps`.
  - `PreToolUse`: adds `stepIdx`, `toolCall: { id, name, args }`.
  - `Stop`: adds `executionNum`, `terminationReason` (`"NO_TOOL_CALL"`), `error`, `fullyIdle`, `continuationActive`.
- **Runtime detection (deterministic, zero-network):**
  - `transcriptPath` or `artifactDirectoryPath` containing `/.gemini/antigravity-cli/` → `agy-cli`
  - `/.gemini/antigravity/` or `/.gemini/antigravity-ide/` → `agy-app`
- **Deterministic `agent_type` classification (`lib/classify.mjs`):**
  1. `isSideQuestion === true` (`CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`) OR line 1 of `transcriptPath` has `step_index > 0` OR `<side_question>` markers → **`side_question`** (`joined = 0`).
  2. `subagentSpec !== null` → **`subagent`**.
  3. Transcript head contains `<subagent_reminder>` → **`subagent`**.
  4. `parentConversationId` is non-empty OR (`rootConversationId` is non-empty AND `rootConversationId !== conversationId`) → **`subagent`**.
  5. Otherwise → **`main`**.

---

## Probe 0.3 — `PreToolUse overwrite` on Eager vs. Lazy MCP Tools

- **Script:** `probes/probe-03-hooks-mcp.mjs`
- **Eager MCP tool (`mcp_config.json` with `"tools": { "<name>": { "eager": true } }`):**
  - Antigravity passes `toolCall.name = "mcp_<serverName>_<toolName>"` and `toolCall.args = { ...toolArgs, toolSummary }`.
  - Returning `{"decision":"allow","overwrite":{"_attest":"..."}}` injected `_attest` directly into the MCP server's `params.arguments`.
  - Notice prepended to tool result: `A pre-tool hook changed the arguments of this tool call before it ran. Changed: _attest.` (compact, 1 line).
- **Lazy MCP tool (`call_mcp_tool`):**
  - Antigravity passes `toolCall.name = "call_mcp_tool"` and `toolCall.args = { ServerName, ToolName, Arguments: { ... } }`.
  - Returning `{"decision":"allow","overwrite":{"Arguments":{ ...existingArgs, "_attest": "..." }}}` injected `_attest` cleanly into the MCP server's `params.arguments`!
  - Notice prepended to tool result: `A pre-tool hook changed the arguments of this tool call before it ran. Changed: Arguments.`
- **Design implication:** Our Antigravity `PreToolUse` hook handles BOTH eager `mcp_*_<tool>` AND lazy `call_mcp_tool` seamlessly!

---

## Probe 0.4 — Claude Code Hook Contract

- **Script:** `probes/probe-04-claude.mjs` against `~/.local/bin/claude` (`v2.1.345`).
- **Exact stdin JSON captured verbatim:**
  - `SessionStart`:
    ```json
    {"session_id":"<claude-session>","transcript_path":"~/.claude/projects/.../<claude-session>.jsonl","cwd":"/private/var/folders/...","hook_event_name":"SessionStart","source":"startup"}
    ```
  - `UserPromptSubmit`:
    ```json
    {"session_id":"<claude-session>","transcript_path":"...","cwd":"/private/var/folders/...","prompt_id":"<prompt-id>","permission_mode":"bypassPermissions","hook_event_name":"UserPromptSubmit","prompt":"..."}
    ```
- **Verified Claude Code hook output contracts (dual attestation defense):**
  - `PreToolUse`: emits `hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...tool_input, _attest: token } }` **AND** writes a short-lived (30s TTL, single-use) row to the SQLite `attestations` table keyed by `(token, peer_id, tool_name, tool_use_id)`. The MCP server verifies `_attest` HMAC primarily, and if a host strips unknown input keys, can verify a matching fresh unused `attestations` row.
  - `UserPromptSubmit`: emits `hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "<peer_message>..." }` when unread messages are atomically claimed.
  - `Stop`: when `!stop_hook_active` and unread `wake_policy === 'auto'` messages exist, atomically claims them and emits `{ decision: "block", reason: "<peer_message>..." }`.

---

## Probe 0.5 — `agentapi get-conversation-metadata` & Sidecar Environment

- **Verified `agentapi get-conversation-metadata <id>` JSON shape:**
  `response.conversationMetadata.metadata` contains `workspaces[]`, `createdAt`, `parentConversationId`, `rootConversationId`, `workspaceUris[]`, `subagentSpec` (`null` on main, `{ typeName, role, initialPrompt, inherit, modelOption, ... }` on subagent), `nestingDepth` (`0` on main, `1+` on subagent), `projectId`, `tags[]`, `interactionMode`.
- **Verified `ConversationService/GetConversation` JSON shape:**
  `{ id, metadata: { createTime, projectId, parentConversationId?, rootConversationId, tags? }, annotations: { title?, archived?, ... }, state: { summary?, runState, updateTime? } }`.
- **Verified Sidecar configuration (`sidecar.json` & `config.json`):**
  - Plugin sidecars live at `~/.gemini/config/plugins/<pluginName>/sidecars/<sidecarName>/sidecar.json` and are enabled in `~/.gemini/config/config.json` under `sidecars["<pluginName>/<sidecarName>"].enabled = true`.
  - Antigravity injects `agentapi` onto the sidecar's `PATH`, sets `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, and exposes `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` in the managed runtime.
  - Sidecar logs automatically go to `~/.gemini/antigravity/sidecar_data/<sidecarId>/logs/`.
