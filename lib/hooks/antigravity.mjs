import fs from 'node:fs';
import path from 'node:path';
import { getConversation } from '../adapters/antigravity-app.mjs';
import { ensureHmacKey, signAttestation } from '../auth.mjs';
import { isPaused } from '../bus.mjs';
import {
  canonicalPeerId,
  detectAgentType,
  detectRuntime,
  readTranscriptHead,
  summarizeTitle,
} from '../classify.mjs';
import { MCP_TOOL_NAMES } from '../config.mjs';
import { openDb } from '../db.mjs';
import { claimQueuedForHook, claimUnansweredRequestsForStop } from '../delivery.mjs';
import { formatBatchEnvelope, formatHumanBannerMarkdown, formatUnansweredStopReminder } from '../envelope.mjs';
import { getPeer, markPeerRunState, registerOrTouchPeer } from '../peers.mjs';

const TOOL_SET = new Set(MCP_TOOL_NAMES);

/**
 * Resolve canonical agy-peers MCP tool name from an Antigravity PreToolUse toolCall.
 * Supports BOTH:
 *   - Eager tools: `mcp_<serverName>_<toolName>` (e.g. `mcp_agy-peers_send_peer`, `mcp_agy-peers_agy-peers_send_peer`, `mcp_claude-mcp_agy-peers_send_peer`)
 *   - Lazy tools: `call_mcp_tool` with `args.ServerName` containing `agy-peers` and `args.ToolName` in MCP_TOOL_NAMES
 */
export function matchAgyPeersToolCall(toolCall) {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const name = toolCall.name;
  const args = toolCall.args || {};

  if (name === 'call_mcp_tool') {
    const serverName = String(args.ServerName || '');
    const toolName = String(args.ToolName || '');
    if (
      TOOL_SET.has(toolName) &&
      (serverName === 'agy-peers' ||
        serverName.endsWith('_agy-peers') ||
        serverName.startsWith('agy-peers_') ||
        serverName === 'peers' ||
        serverName.endsWith('_peers'))
    ) {
      return { mode: 'lazy', toolName, serverName };
    }
    return null;
  }

  if (name.startsWith('mcp_')) {
    for (const toolName of MCP_TOOL_NAMES) {
      if (name.endsWith(`_${toolName}`)) {
        const prefix = name.slice(4, name.length - toolName.length - 1);
        if (
          prefix === 'agy-peers' ||
          prefix.endsWith('_agy-peers') ||
          prefix.startsWith('agy-peers_') ||
          prefix.includes('agy-peers') ||
          prefix === 'peers'
        ) {
          return { mode: 'eager', toolName, serverName: prefix };
        }
      }
    }
  }
  return null;
}

function peerContextFromInput(input, { isSideQuestion = false, title = null } = {}) {
  const nativeId = input.conversationId;
  if (!nativeId) return null;
  const runtime = detectRuntime({
    transcriptPath: input.transcriptPath || '',
    artifactDirectoryPath: input.artifactDirectoryPath || '',
    hookSource: 'agy',
  });
  let transcriptHead = readTranscriptHead(input.transcriptPath);
  if (!transcriptHead && input.transcriptPath && input.transcriptPath.endsWith('transcript_full.jsonl')) {
    transcriptHead = readTranscriptHead(path.join(path.dirname(input.transcriptPath), 'transcript.jsonl'));
  }
  const rootNative = input.rootConversationId || '';
  const agentType = detectAgentType({
    conversationId: nativeId,
    parentConversationId: input.parentConversationId || '',
    rootConversationId: rootNative,
    transcriptHead,
    runtime,
    isSideQuestion,
  });
  const parentPeerId = input.parentConversationId
    ? canonicalPeerId(runtime, input.parentConversationId)
    : rootNative && rootNative !== nativeId
      ? canonicalPeerId(runtime, rootNative)
      : null;
  const rootPeerId = rootNative ? canonicalPeerId(runtime, rootNative) : canonicalPeerId(runtime, nativeId);

  return {
    nativeId,
    runtime,
    peerId: canonicalPeerId(runtime, nativeId),
    agentType,
    parentPeerId,
    rootPeerId,
    title: title || null,
    fallbackTitle: summarizeTitle(input.lastUserInput),
    cwd: input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : null) || null,
    workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
    model: input.modelName || null,
  };
}

export function handleAgyHookEvent(event, input, { overrideHome = null, now = Date.now(), isSideQuestion = false, title = null } = {}) {
  const normalizedEvent = String(event || input?.hookEventName || '').toLowerCase();
  const ctx = peerContextFromInput(input || {}, { isSideQuestion, title });

  if (!ctx) {
    if (normalizedEvent === 'pre-tool-use' || normalizedEvent === 'pretooluse') {
      return { decision: 'allow' };
    }
    if (normalizedEvent === 'stop') {
      return { decision: 'allow' };
    }
    return {};
  }

  const { db, paths } = openDb(overrideHome);
  try {
    if (normalizedEvent === 'session-start' || normalizedEvent === 'sessionstart') {
      registerOrTouchPeer(db, {
        ...ctx,
        runState: 'running',
        now,
      });
      return {};
    }

    if (normalizedEvent === 'pre-tool-use' || normalizedEvent === 'pretooluse') {
      const matched = matchAgyPeersToolCall(input.toolCall);
      if (!matched) {
        return { decision: 'allow' };
      }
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
          runtime: ctx.runtime,
          now,
        },
        key,
      );

      if (matched.mode === 'eager') {
        return {
          decision: 'allow',
          overwrite: {
            _attest: token,
          },
        };
      }
      const existingArgs =
        input.toolCall?.args?.Arguments && typeof input.toolCall.args.Arguments === 'object'
          ? input.toolCall.args.Arguments
          : {};
      return {
        decision: 'allow',
        overwrite: {
          Arguments: {
            ...existingArgs,
            _attest: token,
          },
        },
      };
    }

    if (normalizedEvent === 'pre-invocation' || normalizedEvent === 'preinvocation') {
      const peer = registerOrTouchPeer(db, {
        ...ctx,
        runState: 'running',
        now,
      });
      if (!peer.joined || isPaused(db, paths)) {
        return {};
      }
      const claimed = claimQueuedForHook(db, paths, ctx.peerId, {
        wakePolicies: ['auto', 'passive'],
        claimOwner: `hook:pre-invocation:${process.pid}`,
        now,
      });
      if (claimed.length === 0) {
        return {};
      }
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: formatBatchEnvelope(claimed),
              metadata: {
                user_markdown: formatHumanBannerMarkdown(claimed),
              },
            },
          },
        ],
      };
    }

    if (normalizedEvent === 'stop') {
      const existing = getPeer(db, ctx.peerId) || registerOrTouchPeer(db, { ...ctx, runState: 'idle', now });
      markPeerRunState(db, ctx.peerId, 'idle', now);

      // Strict loop safeguards from docs/hooks.md
      const fullyIdle = input.fullyIdle !== false;
      const continuationActive = Boolean(input.continuationActive);
      const termReason = String(input.terminationReason || 'NO_TOOL_CALL');

      if (!fullyIdle || continuationActive || termReason !== 'NO_TOOL_CALL') {
        return { decision: 'allow' };
      }
      if (!existing.joined || isPaused(db, paths)) {
        return { decision: 'allow' };
      }

      // Only continue for auto-wake messages (NEVER for passive fyi!)
      const claimed = claimQueuedForHook(db, paths, ctx.peerId, {
        wakePolicies: ['auto'],
        claimOwner: `hook:stop:${process.pid}`,
        now,
      });
      if (claimed.length > 0) {
        markPeerRunState(db, ctx.peerId, 'running', now);
        return {
          decision: 'continue',
          reason: formatBatchEnvelope(claimed),
        };
      }

      // Catch-up: remind ONCE if mid-turn PreInvocation requests were deferred and left unanswered
      const unanswered = claimUnansweredRequestsForStop(db, paths, ctx.peerId, { now });
      if (unanswered.length > 0) {
        markPeerRunState(db, ctx.peerId, 'running', now);
        return {
          decision: 'continue',
          reason: formatUnansweredStopReminder(unanswered),
        };
      }

      return { decision: 'allow' };
    }

    return {};
  } finally {
    db.close();
  }
}

export async function runAgyHook(event) {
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
    let isSideQuestion = false;
    let title = null;
    const ev = String(event || input?.hookEventName || '').toLowerCase();
    // On SessionStart, check ConversationService (400ms localhost timeout) so /btw tabs
    // register joined=0 immediately and main conversations pick up their title right away.
    if (
      (ev === 'session-start' || ev === 'sessionstart') &&
      input?.conversationId &&
      process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN
    ) {
      const conv = await getConversation(input.conversationId, { timeoutMs: 400 });
      if (conv.ok && conv.isSideQuestion) {
        isSideQuestion = true;
      }
      if (conv.ok && conv.title) {
        title = conv.title;
      }
    }
    const out = handleAgyHookEvent(event, input, { isSideQuestion, title });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Fail open so ordinary user work is NEVER blocked
    const ev = String(event || '').toLowerCase();
    const fallback = ev === 'pre-tool-use' || ev === 'pretooluse' || ev === 'stop' ? { decision: 'allow' } : {};
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
  }
}
