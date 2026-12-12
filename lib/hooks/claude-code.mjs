import fs from 'node:fs';
import { findAncestorClaudeProcess } from '../adapters/claude-code.mjs';
import { ensureHmacKey, recordAttestationFallback, signAttestation } from '../auth.mjs';
import { isPaused } from '../bus.mjs';
import {
  canonicalPeerId,
  extractClaudeTranscriptTitle,
  isSyntheticClaudePrompt,
  summarizeTitle,
} from '../classify.mjs';
import { MCP_TOOL_NAMES } from '../config.mjs';
import { openDb } from '../db.mjs';
import { claimQueuedForHook, claimUnansweredRequestsForStop } from '../delivery.mjs';
import { formatBatchEnvelope, formatUnansweredStopReminder } from '../envelope.mjs';
import {
  deleteChannelBinding,
  getPeer,
  markPeerRunState,
  registerOrTouchPeer,
  setPeerWakeCapability,
  upsertChannelBinding,
} from '../peers.mjs';

const TOOL_SET = new Set(MCP_TOOL_NAMES);

/**
 * Match Claude Code MCP tool name (`mcp__agy-peers__<tool>` or `mcp__.*agy[_-]peers__<tool>`).
 */
export function matchClaudePeersTool(toolName) {
  if (typeof toolName !== 'string') return null;
  const m = toolName.match(/^mcp__([^_]+(?:[_-][^_]+)*)__([a-z_]+)$/);
  if (!m) return null;
  const [, serverName, fnName] = m;
  if (!TOOL_SET.has(fnName)) return null;
  if (serverName === 'agy-peers' || serverName === 'agy_peers' || serverName.endsWith('agy-peers')) {
    return { serverName, toolName: fnName };
  }
  return null;
}

function peerContextFromClaudeInput(input, { fallbackTitle = null } = {}) {
  const sessionId = input?.session_id;
  if (!sessionId) return null;
  const runtime = 'claude';
  const promptTitle =
    input.prompt && !isSyntheticClaudePrompt(input.prompt) ? summarizeTitle(input.prompt) : null;
  const resolvedFallback =
    fallbackTitle || promptTitle || extractClaudeTranscriptTitle(input.transcript_path);
  return {
    nativeId: sessionId,
    runtime,
    peerId: canonicalPeerId(runtime, sessionId),
    agentType: 'main',
    fallbackTitle: resolvedFallback,
    cwd: input.cwd || null,
    workspacePaths: input.cwd ? [input.cwd] : [],
    // Omit wakeCapability so registerOrTouchPeer defaults to 'hook_only' on INSERT
    // and preserves 'claude_channel' on UPDATE when agy-peers-mcp owns push-wake.
  };
}

export function handleClaudeHookEvent(
  event,
  input,
  { overrideHome = null, now = Date.now(), hostPid = undefined } = {},
) {
  const normalizedEvent = String(event || input?.hook_event_name || '').toLowerCase();
  const ctx = peerContextFromClaudeInput(input || {});
  if (!ctx) return {};

  const resolvedHostPid =
    hostPid !== undefined ? hostPid : findAncestorClaudeProcess()?.pid ?? null;

  const { db, paths } = openDb(overrideHome);
  try {
    if (normalizedEvent === 'session-end' || normalizedEvent === 'sessionend') {
      markPeerRunState(db, ctx.peerId, 'dead', now);
      setPeerWakeCapability(db, ctx.peerId, 'hook_only', {
        expectedCurrent: 'claude_channel',
        now,
      });
      deleteChannelBinding(db, { peerId: ctx.peerId });
      return {};
    }

    if (Number.isInteger(resolvedHostPid) && resolvedHostPid > 1) {
      upsertChannelBinding(db, {
        hostPid: resolvedHostPid,
        peerId: ctx.peerId,
        cwd: ctx.cwd,
        now,
      });
    }

    if (normalizedEvent === 'session-start' || normalizedEvent === 'sessionstart') {
      // SessionStart runs when a tab opens/resumes at the empty prompt box (idle until
      // UserPromptSubmit/PreToolUse/PostToolUse fires). Do not falsely mark it 'running'.
      registerOrTouchPeer(db, {
        ...ctx,
        runState: 'idle',
        now,
      });
      return {};
    }

    if (normalizedEvent === 'pre-tool-use' || normalizedEvent === 'pretooluse') {
      const matched = matchClaudePeersTool(input.tool_name);
      if (!matched) return {};

      registerOrTouchPeer(db, {
        ...ctx,
        runState: 'running',
        now,
      });
      const key = ensureHmacKey(paths.hmacKeyPath);
      const token = signAttestation(
        {
          peerId: ctx.peerId,
          tool: matched.toolName,
          runtime: 'claude',
          now,
        },
        key,
      );

      // Dual attestation: pass _attest in updatedInput AND write a 30s single-use DB fallback row
      recordAttestationFallback(db, {
        token,
        peerId: ctx.peerId,
        toolName: matched.toolName,
        toolUseId: input.tool_use_id || null,
        now,
      });

      const existingInput =
        input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: {
            ...existingInput,
            _attest: token,
          },
        },
      };
    }

    if (normalizedEvent === 'post-tool-use' || normalizedEvent === 'posttooluse') {
      const peer = registerOrTouchPeer(db, {
        ...ctx,
        runState: 'running',
        now,
      });
      if (!peer.joined || isPaused(db, paths)) return {};

      // Near-interruption delivery: surface auto-wake requests/replies right after the current
      // tool step finishes, without interrupting for passive fyi messages.
      const claimed = claimQueuedForHook(db, paths, ctx.peerId, {
        wakePolicies: ['auto'],
        claimOwner: `hook:claude-post-tool:${process.pid}`,
        now,
      });
      if (claimed.length === 0) return {};

      // Option A UX: omit top-level `systemMessage` (which Claude Code prefixes with
      // "PostToolUse:<Tool> says:" on every line) and let the <peer_message> envelope
      // instruct Claude to render a clean Markdown quote before acting.
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: formatBatchEnvelope(claimed),
        },
      };
    }

    if (normalizedEvent === 'user-prompt-submit' || normalizedEvent === 'userpromptsubmit') {
      const peer = registerOrTouchPeer(db, {
        ...ctx,
        runState: 'running',
        now,
      });
      if (!peer.joined || isPaused(db, paths)) return {};

      const claimed = claimQueuedForHook(db, paths, ctx.peerId, {
        wakePolicies: ['auto', 'passive'],
        claimOwner: `hook:claude-prompt:${process.pid}`,
        now,
      });
      if (claimed.length === 0) return {};

      return {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: formatBatchEnvelope(claimed),
        },
      };
    }

    if (normalizedEvent === 'stop') {
      const existing = getPeer(db, ctx.peerId) || registerOrTouchPeer(db, { ...ctx, runState: 'idle', now });
      markPeerRunState(db, ctx.peerId, 'idle', now);

      if (input.stop_hook_active || !existing.joined || isPaused(db, paths)) {
        return {};
      }

      // Only block stop for auto-wake messages (never for passive fyi)
      const claimed = claimQueuedForHook(db, paths, ctx.peerId, {
        wakePolicies: ['auto'],
        claimOwner: `hook:claude-stop:${process.pid}`,
        now,
      });
      if (claimed.length > 0) {
        markPeerRunState(db, ctx.peerId, 'running', now);
        return {
          decision: 'block',
          reason: formatBatchEnvelope(claimed),
        };
      }

      // Catch-up: remind ONCE if mid-turn PostToolUse requests were deferred and left unanswered
      const unanswered = claimUnansweredRequestsForStop(db, paths, ctx.peerId, { now });
      if (unanswered.length > 0) {
        markPeerRunState(db, ctx.peerId, 'running', now);
        return {
          decision: 'block',
          reason: formatUnansweredStopReminder(unanswered),
        };
      }

      return {};
    }

    return {};
  } finally {
    db.close();
  }
}

export async function runClaudeHook(event) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  let input = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  try {
    const out = handleClaudeHookEvent(event, input);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Fail open
    process.stdout.write('{}\n');
  }
}
