import readline from 'node:readline';
import {
  findAncestorClaudeProcess,
  isClaudeChannelCommand,
} from './adapters/claude-code.mjs';
import {
  consumeAttestationFallback,
  ensureHmacKey,
  verifyAttestation,
} from './auth.mjs';
import {
  awaitReply,
  cancelMessage,
  countUnread,
  getPauseState,
  getThreadStatus,
  readInbox,
  replyMessage,
  sendMessage,
} from './bus.mjs';
import { openDb } from './db.mjs';
import { claimQueuedForChannel } from './delivery.mjs';
import { formatChannelNotification } from './envelope.mjs';
import {
  formatTimeAgo,
  getPeer,
  joinBus,
  leaveBus,
  listPeers,
  lookupChannelBinding,
  setPeerWakeCapability,
  updatePeerProfile,
} from './peers.mjs';

const ATTEST_PROP = {
  type: 'string',
  description: 'Internal caller attestation token stamped automatically by PreToolUse hook. Do not set manually.',
};

export const TOOL_DEFINITIONS = [
  {
    name: 'whoami',
    description:
      'Return this conversation’s canonical peer_id, @alias, runtime, agent_type, joined status, unread count, and bus pause state.',
    inputSchema: {
      type: 'object',
      properties: { _attest: ATTEST_PROP },
      additionalProperties: true,
    },
  },
  {
    name: 'bus_join',
    description:
      'Opt THIS specific conversation into the peer bus (required for /btw Side Question tabs before sending or receiving messages). Optionally set a friendly @alias and short purpose.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Optional friendly handle (lowercase slug, without @).' },
        purpose: { type: 'string', description: 'Optional short description of what this conversation is working on.' },
        _attest: ATTEST_PROP,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'bus_leave',
    description:
      'Opt THIS specific conversation out of the peer bus. Immediately stops outbound sends and inbound hook/sidecar wakes for this conversation.',
    inputSchema: {
      type: 'object',
      properties: { _attest: ATTEST_PROP },
      additionalProperties: true,
    },
  },
  {
    name: 'register_peer',
    description: 'Update this conversation’s friendly @alias and/or short purpose description.',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Friendly handle (lowercase slug, without @).' },
        purpose: { type: 'string', description: 'Short description of this agent’s current task.' },
        title: { type: 'string', description: 'Optional display title.' },
        _attest: ATTEST_PROP,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'list_peers',
    description:
      'List active and recent peers on the agy-peers bus (primarily for Antigravity cross-conversation and Antigravity<->Claude Code messaging; Claude-to-Claude is supported if explicitly requested, but prefer Claude Code native SendMessage/ListAgents by default). Hides unjoined /btw Side Question tabs by default.',
    inputSchema: {
      type: 'object',
      properties: {
        include_unjoined: { type: 'boolean', description: 'Include peers with joined=false (e.g. unjoined /btw tabs).' },
        include_dead: { type: 'boolean', description: 'Include dead/deleted peers.' },
        runtime: { type: 'string', enum: ['agy-app', 'agy-cli', 'claude'], description: 'Filter by runtime.' },
        agent_type: { type: 'string', enum: ['main', 'subagent', 'side_question'], description: 'Filter by agent type.' },
        project: { type: 'string', description: 'Optional project/workspace folder name filter (e.g. "my-app").' },
        _attest: ATTEST_PROP,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'send_peer',
    description:
      'Send a message over agy-peers by @alias or peer_id (primarily for Antigravity cross-conversation and Antigravity <-> Claude Code; Claude-to-Claude is supported if explicitly requested, but prefer Claude Code native SendMessage/ListAgents by default). Use kind="request" when expecting a reply, kind="reply" for answers, and kind="fyi" for passive non-waking notes.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient @alias or canonical peer_id.' },
        message: { type: 'string', description: 'Message content (bodies >8 KB automatically spill to an attachment file).' },
        kind: { type: 'string', enum: ['request', 'reply', 'fyi'], default: 'request' },
        thread_id: { type: 'string', description: 'Optional existing thread_id to continue.' },
        reply_to: { type: 'string', description: 'Optional msg_id this message replies to.' },
        max_hops: { type: 'integer', description: 'Optional hop budget for a new thread (default 6, max 12).' },
        subject: { type: 'string', description: 'Optional short subject for a new thread.' },
        _attest: ATTEST_PROP,
      },
      required: ['to', 'message'],
      additionalProperties: true,
    },
  },
  {
    name: 'reply_peer',
    description:
      'Reply to a specific peer message by msg_id (automatically routes to sender in the same thread and acks the original message). Keep default kind="reply" when answering a request so the requester is woken. Do not send empty "thanks" replies.',
    inputSchema: {
      type: 'object',
      properties: {
        msg_id: { type: 'string', description: 'The msg_id being replied to.' },
        message: { type: 'string', description: 'Reply content.' },
        kind: { type: 'string', enum: ['reply', 'fyi'], default: 'reply' },
        _attest: ATTEST_PROP,
      },
      required: ['msg_id', 'message'],
      additionalProperties: true,
    },
  },
  {
    name: 'cancel_message',
    description:
      'Cancel/retract a previously sent message by msg_id if it is still queued (undelivered). Refunds the thread hop and wake rate-limit slot. Returns error="already_delivered" if the message was already claimed or delivered.',
    inputSchema: {
      type: 'object',
      properties: {
        msg_id: { type: 'string', description: 'The queued msg_id to cancel.' },
        reason: { type: 'string', description: 'Optional cancellation reason.' },
        _attest: ATTEST_PROP,
      },
      required: ['msg_id'],
      additionalProperties: true,
    },
  },
  {
    name: 'read_inbox',
    description: 'Read unread or thread messages addressed to this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean', default: true },
        thread_id: { type: 'string', description: 'Optional thread_id filter.' },
        ack: { type: 'boolean', default: false, description: 'Mark returned messages as acked.' },
        limit: { type: 'integer', default: 50 },
        _attest: ATTEST_PROP,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'await_reply',
    description:
      'Bounded synchronous wait for a reply to msg_id or thread_id (default 45s, max 240s). Returns status="replied" or cleanly returns status="pending_async" on timeout so you can go idle and be woken later.',
    inputSchema: {
      type: 'object',
      properties: {
        msg_id: { type: 'string', description: 'Wait for a reply after this msg_id.' },
        thread_id: { type: 'string', description: 'Or wait for a reply in this thread_id.' },
        timeout_seconds: { type: 'integer', default: 45, minimum: 1, maximum: 240 },
        _attest: ATTEST_PROP,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'thread_status',
    description: 'Inspect a thread’s messages, hop count, and delivery states; optionally close the thread.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: 'Thread ID to inspect.' },
        close: { type: 'boolean', default: false, description: 'Set true to close the thread.' },
        _attest: ATTEST_PROP,
      },
      required: ['thread_id'],
      additionalProperties: true,
    },
  },
];

export function authenticateToolCall(toolName, args, db, paths, now = Date.now()) {
  const token = args?._attest;
  if (typeof token === 'string' && token.length > 0) {
    const key = ensureHmacKey(paths.hmacKeyPath);
    const verified = verifyAttestation(token, { expectedTool: toolName, now }, key);
    if (!verified.ok) {
      return {
        ok: false,
        error: verified.error,
        hint: 'Caller attestation token failed verification.',
      };
    }
    return { ok: true, peerId: verified.payload.peer_id, runtime: verified.payload.runtime };
  }

  // Fallback for Claude Code if host strips unknown keys from updatedInput:
  // single-use 30s DB row written by PreToolUse hook.
  const fb = consumeAttestationFallback(db, { toolName, now });
  if (fb.ok) {
    return { ok: true, peerId: fb.payload.peer_id, runtime: fb.payload.runtime };
  }

  return {
    ok: false,
    error: 'missing_caller_attestation',
    hint: 'Caller identity could not be verified. Ensure the agy-peers PreToolUse hook is installed and enabled.',
  };
}

export async function dispatchToolCall(
  toolName,
  rawArgs = {},
  { overrideHome = null, now = Date.now(), onAuthenticated = null } = {},
) {
  const { db, paths } = openDb(overrideHome);
  try {
    const auth = authenticateToolCall(toolName, rawArgs, db, paths, now);
    if (!auth.ok) {
      return auth;
    }
    const peerId = auth.peerId;
    if (typeof onAuthenticated === 'function') {
      try {
        onAuthenticated({ peerId, runtime: auth.runtime });
      } catch {
        // non-fatal
      }
    }

    if (toolName === 'whoami') {
      const peer = getPeer(db, peerId);
      const unread = countUnread(db, peerId);
      const pause = getPauseState(db, paths);
      return {
        ok: true,
        peer,
        unread_count: unread,
        bus_paused: pause.paused,
        pause_reason: pause.reason,
      };
    }

    if (toolName === 'bus_join') {
      return joinBus(db, peerId, {
        alias: rawArgs.alias,
        purpose: rawArgs.purpose,
        now,
      });
    }

    if (toolName === 'bus_leave') {
      return leaveBus(db, peerId, { now });
    }

    if (toolName === 'register_peer') {
      return updatePeerProfile(db, peerId, {
        alias: rawArgs.alias,
        purpose: rawArgs.purpose,
        title: rawArgs.title,
        now,
      });
    }

    if (toolName === 'list_peers') {
      const peers = listPeers(db, {
        includeUnjoined: Boolean(rawArgs.include_unjoined),
        includeDead: Boolean(rawArgs.include_dead),
        runtime: rawArgs.runtime || null,
        agentType: rawArgs.agent_type || null,
        project: rawArgs.project || null,
      });
      const ambiguousProjects = {};
      for (const p of peers) {
        if (p.project && p.same_project_count > 1) {
          ambiguousProjects[p.project] = p.same_project_count;
        }
      }
      return {
        ok: true,
        self_peer_id: peerId,
        count: peers.length,
        ambiguous_projects: ambiguousProjects,
        peers: peers.map((p) => ({
          peer_id: p.peer_id,
          alias: `@${p.alias}`,
          alias_custom: p.alias_custom,
          project: p.project,
          same_project_count: p.same_project_count,
          runtime: p.runtime,
          agent_type: p.agent_type,
          run_state: p.run_state,
          joined: p.joined,
          cwd: p.cwd,
          title: p.title,
          purpose: p.purpose,
          parent_peer_id: p.parent_peer_id,
          wake_capability: p.wake_capability,
          last_heartbeat_at: p.last_heartbeat_at,
          updated_at: p.updated_at,
          created_at: p.created_at,
          last_active_ago: formatTimeAgo(p.last_heartbeat_at, now),
          is_self: p.peer_id === peerId,
        })),
      };
    }

    if (toolName === 'send_peer') {
      return sendMessage(db, paths, {
        fromPeerId: peerId,
        to: rawArgs.to,
        message: rawArgs.message,
        kind: rawArgs.kind || 'request',
        threadId: rawArgs.thread_id || null,
        replyTo: rawArgs.reply_to || null,
        maxHops: rawArgs.max_hops,
        subject: rawArgs.subject || null,
        now,
      });
    }

    if (toolName === 'reply_peer') {
      return replyMessage(db, paths, {
        fromPeerId: peerId,
        msgId: rawArgs.msg_id,
        message: rawArgs.message,
        kind: rawArgs.kind || 'reply',
        now,
      });
    }

    if (toolName === 'cancel_message') {
      return cancelMessage(db, {
        peerId,
        msgId: rawArgs.msg_id,
        reason: rawArgs.reason || 'cancelled by sender',
        now,
      });
    }

    if (toolName === 'read_inbox') {
      return readInbox(db, {
        peerId,
        unreadOnly: rawArgs.unread_only !== false,
        threadId: rawArgs.thread_id || null,
        ack: Boolean(rawArgs.ack),
        limit: rawArgs.limit,
        now,
      });
    }

    if (toolName === 'await_reply') {
      return await awaitReply(db, {
        peerId,
        msgId: rawArgs.msg_id || null,
        threadId: rawArgs.thread_id || null,
        timeoutSeconds: rawArgs.timeout_seconds,
      });
    }

    if (toolName === 'thread_status') {
      return getThreadStatus(db, {
        threadId: rawArgs.thread_id,
        close: Boolean(rawArgs.close),
        now,
      });
    }

    return { ok: false, error: `unknown_tool:${toolName}` };
  } finally {
    db.close();
  }
}

function normalizeClaudePeerId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('claude:') ? trimmed : `claude:${trimmed}`;
}

export function startMcpStdioServer({
  input = process.stdin,
  output = process.stdout,
  overrideHome = null,
  channelPollMs = 500,
  channelModeOverride = null,
  sessionIdOverride = null,
  findAncestorFn = findAncestorClaudeProcess,
  registerSignals = true,
} = {}) {
  const send = (obj) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  const ancestor = (() => {
    try {
      return typeof findAncestorFn === 'function' ? findAncestorFn() : null;
    } catch {
      return null;
    }
  })();

  let channelPushActive = false;
  let pollTimer = null;
  let polling = false;
  let cleanedUp = false;
  let channelDbHandle = null;
  let boundPeerId = null;
  let toolAuthenticatedPeerId = null;

  const ensureChannelDb = () => {
    if (!channelDbHandle) {
      channelDbHandle = openDb(overrideHome);
    }
    return channelDbHandle;
  };

  const resolveDesiredClaudePeerId = (db) => {
    const explicit = normalizeClaudePeerId(
      sessionIdOverride !== null ? sessionIdOverride : process.env.AGY_PEERS_SESSION_ID,
    );
    if (explicit) {
      const peer = getPeer(db, explicit);
      if (peer && peer.runtime === 'claude' && peer.run_state !== 'dead') {
        return explicit;
      }
    }

    if (ancestor?.pid) {
      const binding = lookupChannelBinding(db, ancestor.pid);
      if (binding?.peer_id) {
        const peer = getPeer(db, binding.peer_id);
        if (peer && peer.runtime === 'claude' && peer.run_state !== 'dead') {
          return binding.peer_id;
        }
      }
    }

    if (toolAuthenticatedPeerId) {
      const peer = getPeer(db, toolAuthenticatedPeerId);
      if (peer && peer.runtime === 'claude' && peer.run_state !== 'dead') {
        return toolAuthenticatedPeerId;
      }
    }

    return null;
  };

  const pollChannelOnce = () => {
    if (!channelPushActive || polling || cleanedUp) return;
    polling = true;
    try {
      const { db, paths } = ensureChannelDb();
      const nextPeerId = resolveDesiredClaudePeerId(db);

      if (nextPeerId !== boundPeerId) {
        if (boundPeerId) {
          setPeerWakeCapability(db, boundPeerId, 'hook_only', {
            expectedCurrent: 'claude_channel',
          });
        }
        boundPeerId = nextPeerId;
        if (boundPeerId) {
          setPeerWakeCapability(db, boundPeerId, 'claude_channel');
        }
      } else if (boundPeerId) {
        const currentPeer = getPeer(db, boundPeerId);
        if (currentPeer && currentPeer.wake_capability !== 'claude_channel') {
          setPeerWakeCapability(db, boundPeerId, 'claude_channel');
        }
      }

      if (!boundPeerId) return;

      const claimed = claimQueuedForChannel(db, paths, boundPeerId, {
        claimOwner: `channel:${process.pid}`,
      });
      for (const item of claimed) {
        send(formatChannelNotification(item));
      }
    } catch {
      // Never crash stdio MCP server on transient SQLite lock or poll errors
    } finally {
      polling = false;
    }
  };

  const startChannelPoller = () => {
    if (!channelPushActive || pollTimer || cleanedUp) return;
    pollChannelOnce();
    const intervalMs = Math.max(50, Number(channelPollMs) || 500);
    pollTimer = setInterval(pollChannelOnce, intervalMs);
    pollTimer.unref?.();
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    try {
      if (boundPeerId) {
        const handle = channelDbHandle || openDb(overrideHome);
        setPeerWakeCapability(handle.db, boundPeerId, 'hook_only', {
          expectedCurrent: 'claude_channel',
        });
        if (!channelDbHandle) {
          handle.db.close();
        }
      }
    } catch {
      // ignore cleanup errors
    }
    if (channelDbHandle) {
      try {
        channelDbHandle.db.close();
      } catch {
        // ignore
      }
      channelDbHandle = null;
    }
    if (registerSignals) {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  };

  const onSignal = () => {
    cleanup();
    process.exit(0);
  };

  if (registerSignals) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('close', cleanup);

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = req;

    try {
      if (method === 'initialize') {
        const clientName = String(params?.clientInfo?.name || '');
        const envEnabled = process.env.AGY_PEERS_CLAUDE_CHANNEL === '1';
        const cmdEnabled = Boolean(ancestor && isClaudeChannelCommand(ancestor.command));
        channelPushActive =
          channelModeOverride !== null
            ? Boolean(channelModeOverride)
            : envEnabled || (cmdEnabled && (!clientName || /claude/i.test(clientName)));

        const capabilities = channelPushActive
          ? { tools: {}, experimental: { 'claude/channel': {} } }
          : { tools: {} };

        const baseInstructions =
          'agy-peers is primarily for Antigravity cross-conversation and Antigravity<->Claude Code messaging. Claude-to-Claude is supported if explicitly requested, but not recommended by default (prefer Claude Code native SendMessage/ListAgents). Side Question (/btw) tabs must call bus_join() first. Never send empty "thanks" replies.';
        const instructions = channelPushActive
          ? `${baseInstructions} Incoming peer messages arrive in real time as <channel source="agy-peers"> notifications; quote the message briefly to the user and reply via reply_peer(msg_id="...", message="...").`
          : baseInstructions;

        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities,
            serverInfo: { name: 'agy-peers', version: '1.0.0' },
            instructions,
          },
        });
        return;
      }

      if (method === 'notifications/initialized') {
        if (channelPushActive) {
          startChannelPoller();
        }
        return;
      }

      if (method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        if (channelPushActive) {
          startChannelPoller();
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const result = await dispatchToolCall(toolName, toolArgs, {
          overrideHome,
          onAuthenticated: ({ peerId, runtime }) => {
            if (runtime === 'claude') {
              toolAuthenticatedPeerId = peerId;
            }
          },
        });
        if (channelPushActive) {
          startChannelPoller();
          pollChannelOnce();
        }
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: !result.ok,
          },
        });
        return;
      }

      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err?.message || String(err) },
        });
      }
    }
  });

  rl.cleanup = cleanup;
  return rl;
}
