import readline from 'node:readline';
import { openDb } from './db.mjs';
import { claimQueuedForChannel } from './delivery.mjs';
import { formatStreamWakePrompt } from './envelope.mjs';
import {
  deleteChannelBinding,
  getPeer,
  markPeerRunState,
  setPeerWakeCapability,
  upsertChannelBinding,
} from './peers.mjs';

/**
 * Return true iff argv enables Claude Code's bidirectional stream-json stdio protocol
 * (used by VS Code's Claude Code extension).
 */
export function hasStreamJsonFlags(args = []) {
  let hasInput = false;
  let hasOutput = false;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (a === '--input-format' && args[i + 1] === 'stream-json') {
      hasInput = true;
    } else if (a === '--input-format=stream-json') {
      hasInput = true;
    } else if (a === '--output-format' && args[i + 1] === 'stream-json') {
      hasOutput = true;
    } else if (a === '--output-format=stream-json') {
      hasOutput = true;
    }
  }
  return hasInput && hasOutput;
}

/**
 * Extract `--resume=<id>` or `--resume <id>` from Claude argv if present.
 */
export function extractResumeSessionId(args = []) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (a.startsWith('--resume=')) {
      const val = a.slice('--resume='.length).trim();
      if (val) return val;
    } else if ((a === '--resume' || a === '-r') && args[i + 1] && !String(args[i + 1]).startsWith('-')) {
      return String(args[i + 1]).trim();
    }
  }
  return null;
}

/**
 * Transparent bidirectional NDJSON proxy between VS Code (host) and Claude Code (`--input-format stream-json`
 * + `--output-format stream-json`). When the Claude session is idle, polls `bus.db` for queued auto-wake
 * peer messages, atomically claims them (`queued -> delivered_channel`), and injects a standard
 * `{"type":"user",...}` line onto Claude's stdin so the VS Code tab wakes up and streams live.
 */
export function createClaudeStreamBridge({
  hostStdin,
  hostStdout,
  childStdin,
  childStdout,
  childPid = null,
  initialSessionId = null,
  cwd = process.cwd(),
  overrideHome = null,
  pollMs = 500,
  idleDebounceMs = 250,
} = {}) {
  let sessionId = initialSessionId || null;
  let boundPeerId = null;
  let initialized = false;
  let busy = false;
  let lastIdleAt = 0;
  let polling = false;
  let closed = false;
  let pollTimer = null;
  let dbHandle = null;

  const pendingHostControlReqs = new Set();
  const pendingChildControlReqs = new Set();

  const ensureDb = () => {
    if (!dbHandle) {
      dbHandle = openDb(overrideHome);
    }
    return dbHandle;
  };

  const writeToChild = (line) => {
    if (closed || !childStdin || childStdin.destroyed || childStdin.writableEnded) return false;
    try {
      childStdin.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const writeToHost = (line) => {
    if (!hostStdout || hostStdout.destroyed || hostStdout.writableEnded) return false;
    try {
      hostStdout.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const syncBinding = () => {
    if (!sessionId || closed) return;
    const desiredPeerId = `claude:${sessionId}`;
    try {
      const { db } = ensureDb();
      const peer = getPeer(db, desiredPeerId);
      if (!peer || peer.run_state === 'dead') return;

      if (boundPeerId && boundPeerId !== desiredPeerId) {
        setPeerWakeCapability(db, boundPeerId, 'hook_only', {
          expectedCurrent: 'claude_channel',
        });
      }
      boundPeerId = desiredPeerId;
      if (peer.wake_capability !== 'claude_channel') {
        setPeerWakeCapability(db, boundPeerId, 'claude_channel');
      }
      if (Number.isInteger(childPid) && childPid > 1) {
        upsertChannelBinding(db, { hostPid: childPid, peerId: boundPeerId, cwd });
      }
    } catch {
      // Never disturb stream forwarding on transient DB errors
    }
  };

  const canInjectNow = (now = Date.now()) => {
    return (
      !closed &&
      initialized &&
      !busy &&
      Boolean(sessionId) &&
      pendingHostControlReqs.size === 0 &&
      pendingChildControlReqs.size === 0 &&
      now - lastIdleAt >= idleDebounceMs
    );
  };

  const pollOnce = () => {
    if (polling || closed) return;
    polling = true;
    try {
      syncBinding();
      if (!boundPeerId || !canInjectNow()) return;

      const { db, paths } = ensureDb();
      const claimed = claimQueuedForChannel(db, paths, boundPeerId, {
        claimOwner: `vscode-bridge:${process.pid}`,
      });
      if (claimed.length === 0) return;

      const promptText = formatStreamWakePrompt(claimed);
      const payload = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: promptText },
        session_id: sessionId,
      });

      busy = true;
      const ok = writeToChild(payload);
      if (ok) {
        markPeerRunState(db, boundPeerId, 'running');
      } else {
        busy = false;
      }
    } catch {
      // Fail open: never crash the VS Code Claude wrapper
    } finally {
      polling = false;
    }
  };

  const startPoller = () => {
    if (pollTimer || closed) return;
    const ms = Math.max(50, Number(pollMs) || 500);
    pollTimer = setInterval(pollOnce, ms);
    pollTimer.unref?.();
  };

  // Host (VS Code) -> Child (Claude)
  const hostRl = readline.createInterface({ input: hostStdin, crlfDelay: Infinity });
  hostRl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.type === 'user') {
          busy = true;
        } else if (obj?.type === 'control_request' && obj.request_id) {
          pendingHostControlReqs.add(String(obj.request_id));
        } else if (obj?.type === 'control_response' && obj.response?.request_id) {
          pendingChildControlReqs.delete(String(obj.response.request_id));
        }
      } catch {
        // Non-JSON line: pass through untouched
      }
    }
    writeToChild(line);
  });
  hostRl.on('close', () => {
    try {
      if (childStdin && !childStdin.destroyed && !childStdin.writableEnded) {
        childStdin.end();
      }
    } catch {
      // ignore
    }
  });

  // Child (Claude) -> Host (VS Code)
  const childRl = readline.createInterface({ input: childStdout, crlfDelay: Infinity });
  childRl.on('line', (line) => {
    // Always forward to VS Code immediately before any local bookkeeping
    writeToHost(line);

    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const obj = JSON.parse(trimmed);
      if (typeof obj?.session_id === 'string' && obj.session_id.trim()) {
        if (obj.session_id !== sessionId) {
          sessionId = obj.session_id;
          syncBinding();
        }
      }

      if (obj?.type === 'control_response') {
        const reqId = obj.response?.request_id;
        if (reqId) pendingHostControlReqs.delete(String(reqId));
        const inner = obj.response?.response;
        if (inner && typeof inner === 'object' && 'session_state' in inner) {
          initialized = true;
          const isBusy = Boolean(inner.work_in_flight?.busy) || inner.session_state === 'running';
          busy = isBusy;
          if (!isBusy) {
            lastIdleAt = Date.now();
          }
          syncBinding();
          startPoller();
        }
      } else if (obj?.type === 'control_request' && obj.request_id) {
        pendingChildControlReqs.add(String(obj.request_id));
      } else if (obj?.type === 'system' && obj.subtype === 'init') {
        initialized = true;
        syncBinding();
        startPoller();
      } else if (obj?.type === 'system' && obj.subtype === 'status') {
        if (obj.status === 'requesting' || obj.status === 'compacting') {
          busy = true;
        }
      } else if (obj?.type === 'result') {
        initialized = true;
        busy = false;
        lastIdleAt = Date.now();
        syncBinding();
        startPoller();
      }
    } catch {
      // Non-JSON output already forwarded verbatim
    }
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    try {
      hostRl.close();
    } catch {
      // ignore
    }
    try {
      childRl.close();
    } catch {
      // ignore
    }
    try {
      if (boundPeerId) {
        const handle = dbHandle || openDb(overrideHome);
        setPeerWakeCapability(handle.db, boundPeerId, 'hook_only', {
          expectedCurrent: 'claude_channel',
        });
        if (Number.isInteger(childPid) && childPid > 1) {
          deleteChannelBinding(handle.db, { hostPid: childPid });
        }
        if (!dbHandle) {
          handle.db.close();
        }
      }
    } catch {
      // ignore
    }
    if (dbHandle) {
      try {
        dbHandle.db.close();
      } catch {
        // ignore
      }
      dbHandle = null;
    }
  };

  return {
    pollOnce,
    cleanup,
    getState: () => ({
      sessionId,
      boundPeerId,
      initialized,
      busy,
      pendingHostControlReqs: pendingHostControlReqs.size,
      pendingChildControlReqs: pendingChildControlReqs.size,
    }),
  };
}
