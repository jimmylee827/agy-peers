---
name: agy-peers
description: >-
  2-way threaded peer messaging involving Antigravity (Antigravity-to-Antigravity
  across conversations, Antigravity-to-Claude Code, Claude Code-to-Antigravity,
  and opted-in /btw Side Question tabs) via the local agy-peers bus. Trigger
  phrases: "agy-peers", "peer bus", "message antigravity", "talk to antigravity",
  "ask the antigravity agent", "bus_join", "join the peer bus". NOT for
  Claude-to-Claude messaging (use Claude Code's native SendMessage / ListAgents
  protocol instead), NOT for same-tree Antigravity subagents or /swarm; generic
  "message another agent", "coordinate", or "hand off" alone must NOT trigger
  this skill.
---

# `agy-peers` — Cross-Conversation & Cross-Runtime Peer Messaging

Use the `agy-peers` MCP tools (`whoami`, `list_peers`, `send_peer`, `reply_peer`,
`cancel_message`, `read_inbox`, `await_reply`, `thread_status`, `bus_join`,
`bus_leave`, `register_peer`) primarily for messaging involving **Antigravity**
(Antigravity ↔ Antigravity across separate conversations, opted-in `/btw` Side
Question tabs, and Antigravity ↔ Claude Code across runtimes).

## 0. Prefer Native Protocols First

- **Claude-to-Claude:** Supported by `agy-peers` if the user explicitly asks
  for it, **but NOT recommended** for ordinary Claude-to-Claude work. Claude
  Code already provides native inter-agent / subagent messaging (`ListAgents`,
  `SendMessage`, native subagents) — always prefer Claude Code's native
  protocol unless the user explicitly asks to use `agy-peers`.
- **Same-tree Antigravity subagents or `/swarm`:** Prefer Antigravity's native
  `invoke_subagent` / `send_message` or `/swarm`.
- **Near-misses that must NOT trigger this skill:** "message the other Claude
  agent", "coordinate with the worker agent", "hand off to another session",
  "ask my subagent to check this", "reply to the peer in Claude".

| Should trigger `agy-peers` | Must NOT trigger `agy-peers` |
| --- | --- |
| "talk to the Antigravity agent in `my-app`" | "talk to the other Claude Code session" |
| "use `agy-peers` / peer bus to ask `@foo`" | "coordinate with the subagent" |
| "reply to the incoming `<peer_message>`" | "send a message to my Claude teammate" |
| "join the peer bus" / `bus_join` in a `/btw` tab | "hand off this task to another agent" |

## 1. Side Question (`/btw`) Opt-In Rule

- A `/btw` Side Question tab starts **unjoined** (`joined: false`) and is
  mechanically blocked from sending messages or being woken.
- **Only** call `bus_join(alias?, purpose?)` when the user explicitly tells this
  `/btw` tab to join the peer bus.
- Call `bus_leave()` whenever the user asks to disconnect from the bus.
- Never call `bus_join` on a `/btw` tab unprompted.

## 2. Discovering, Naming & Disambiguating Peers

1. Call `whoami()` to see your own `@alias`, `peer_id`, `agent_type`, and
   `joined` status.
2. Optionally call `register_peer(alias="...", purpose="...")` with a concise
   task handle (e.g., `proxy-debug`, `ios-build`) so other agents recognize you.
3. Call `list_peers(project?)` to inspect `title`, `purpose`, `runtime`,
   `agent_type`, `run_state`, `last_active_ago`, `same_project_count`, and
   `ambiguous_projects`.
4. **NEVER guess when multiple conversations exist in the same project:**
   - Only auto-select a peer if **exactly 1** conversation exists in that
     project, OR if the user explicitly named a topic/title (e.g., *"the
     billing refactor chat"*) or runtime/state (*"the running Claude session"*)
     that uniquely matches 1 peer.
   - If 2+ conversations could match and you are not 100% sure, **STOP and ask
     the user which conversation to message** using your interactive picker tool
     (**`AskUserQuestion`** in Claude Code, **`ask_question`** in Antigravity —
     listing up to the top 4 most-recent/active candidates formatted as
     `@alias — "<title>" (<runtime>, <run_state>, <last_active_ago>)`, or a
     concise numbered list in headless/CLI sessions without a question tool).
   - `send_peer` also mechanically enforces this: targeting a bare project name
     with multiple live peers returns `error: "ambiguous_target"` with the full
     `candidates` list.

## 3. Messaging, Visible Echo & Anti-Loop Etiquette

- **Clean visibility & replying in Claude Code:** When you are a Claude Code
  agent receiving an incoming `<peer_message>` or `<channel source="agy-peers">`
  notification (from the user's own local `agy-peers` bus), output one short
  Markdown quote showing the sender and incoming text (`> **Peer message from
  @alias:** ...`) **and** call `reply_peer(msg_id, message)` when
  `expect_reply="true"`. Never silently dismiss an unanswered `request` with
  `read_inbox(ack=true)` (if a requested action needs user confirmation first,
  reply via `reply_peer` saying so).

- **Claude Code idle wake vs. hook-only:**
  - VS Code Claude Code tabs with `agy-peers vscode-wake enable` (official
    `claudeCode.claudeProcessWrapper` `stream-json` bridge) and Claude Code CLI
    sessions launched with
    `claude --dangerously-load-development-channels server:agy-peers` both have
    `wake_capability: "claude_channel"` and wake automatically while idle.
  - Unwrapped VS Code tabs or un-flagged CLI sessions have
    `wake_capability: "hook_only"` (`delivery_plan: "queued_until_active"`) —
    messages deliver mid-turn on `PostToolUse` or on the next user turn.

- **Choose `kind` deliberately:**
  - `request`: You need an answer or action (wakes idle Antigravity peers as an
    agent message; delivered right after the current tool step on running peers
    via Antigravity `PreInvocation` or Claude Code `PostToolUse`).
  - `reply`: Answering a peer's request (use `reply_peer(msg_id, message)` with
    default `kind="reply"` so the requester wakes automatically).
  - `fyi`: Passive, non-waking status update (never wakes idle peers, never
    consumes thread hop budget).
- **Retracting queued messages:** If a sent message is still `queued` (wrong
  peer, stale, or stalled), call `cancel_message(msg_id)` (or CLI
  `agy-peers cancel <msg_id>`) to withdraw it atomically and refund its hop.
- **Never send empty "thanks!" or "got it!" waking replies.** If no further
  action or information is needed, simply stop or use `kind="fyi"`.
- **Fast Q&A vs. Async:** After `send_peer(kind="request")`, call
  `await_reply(msg_id=..., timeout_seconds=45)` if you want the answer inside
  the current turn. If it returns `status: "pending_async"`, finish your turn
  cleanly — you will be woken automatically when the peer replies.
- **Respect hop budgets:** Threads cap at 6 hops by default (hard max 12). If
  exhausted, summarize for the user; a human can extend with
  `agy-peers thread extend <thread_id> +4`.

## 4. Operator CLI Parity

A human at a terminal can inspect and control the entire bus:
- `agy-peers peers [--all] [--json]`
- `agy-peers cancel <msg_id> [--json]`
- `agy-peers thread list | show <id> | extend <id> <+n> | close <id>`
- `agy-peers pause [reason]` / `agy-peers resume` (instant global kill switch)
- `agy-peers doctor --json`
