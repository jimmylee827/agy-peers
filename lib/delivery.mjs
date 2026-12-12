import process from 'node:process';
import {
  CLAIM_LEASE_MS,
  DAEMON_POLL_MS,
  MAX_DELIVERY_ATTEMPTS,
  RECONCILE_INTERVAL_MS,
  RETRY_BACKOFF_MS,
  RUNNING_GRACE_MS,
  STALE_RUNNING_MS,
} from './config.mjs';
import { isPaused, sendMessage } from './bus.mjs';
import { claudeTranscriptPathForSession, extractClaudeTranscriptTitle, isSyntheticClaudePrompt } from './classify.mjs';
import { openDb, withImmediateTransaction } from './db.mjs';
import { formatPeerMessage, formatRelayMessage } from './envelope.mjs';
import { getPeer, markPeerRunState, reapDeadChannelBindings } from './peers.mjs';
import { deliverAgentApi, getConversation } from './adapters/antigravity-app.mjs';
import { deliverCliResume } from './adapters/antigravity-cli.mjs';
import { notifyClaudePending } from './adapters/claude-code.mjs';

/**
 * Atomically claim queued messages for an active peer inside a hook (PreInvocation /
 * UserPromptSubmit / Stop). Uses BEGIN IMMEDIATE so hooks and Sidecar can never
 * double-deliver the same msg_id.
 */
export function claimQueuedForHook(
  db,
  paths,
  peerId,
  { wakePolicies = ['auto', 'passive'], claimOwner = 'hook', now = Date.now() } = {},
) {
  if (isPaused(db, paths)) {
    return [];
  }
  if (!Array.isArray(wakePolicies) || wakePolicies.length === 0) {
    return [];
  }

  return withImmediateTransaction(db, () => {
    const peer = getPeer(db, peerId);
    if (!peer || !peer.joined || peer.run_state === 'dead') {
      return [];
    }

    const placeholders = wakePolicies.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT * FROM messages
         WHERE to_peer_id = ?
           AND delivery_state = 'queued'
           AND wake_policy IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .all(peerId, ...wakePolicies);

    if (rows.length === 0) return [];

    const upd = db.prepare(
      `UPDATE messages
       SET delivery_state = 'delivered_hook',
           delivered_at = ?,
           claim_owner = ?,
           claim_expires_at = NULL
       WHERE msg_id = ? AND delivery_state = 'queued'`,
    );

    const claimed = [];
    for (const msg of rows) {
      const res = upd.run(now, claimOwner, msg.msg_id);
      if (res.changes === 1) {
        const fromPeer = getPeer(db, msg.from_peer_id);
        const thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(msg.thread_id);
        claimed.push({
          msg: { ...msg, delivery_state: 'delivered_hook', delivered_at: now },
          fromPeer,
          toPeer: peer,
          thread,
        });
      }
    }
    return claimed;
  });
}

/**
 * Atomically claim queued auto-wake messages for an MCP server pushing official
 * Claude Code `notifications/claude/channel` notifications directly over stdio.
 * Uses BEGIN IMMEDIATE so hooks, Sidecar, and channel push can never double-deliver.
 */
export function claimQueuedForChannel(
  db,
  paths,
  peerId,
  { claimOwner = `channel:${process.pid}`, now = Date.now() } = {},
) {
  if (isPaused(db, paths)) {
    return [];
  }

  return withImmediateTransaction(db, () => {
    const peer = getPeer(db, peerId);
    if (!peer || !peer.joined || peer.run_state === 'dead') {
      return [];
    }

    const rows = db
      .prepare(
        `SELECT * FROM messages
         WHERE to_peer_id = ?
           AND delivery_state = 'queued'
           AND wake_policy = 'auto'
         ORDER BY created_at ASC`,
      )
      .all(peerId);

    if (rows.length === 0) return [];

    const upd = db.prepare(
      `UPDATE messages
       SET delivery_state = 'delivered_channel',
           delivered_at = ?,
           claim_owner = ?,
           claim_expires_at = NULL
       WHERE msg_id = ? AND delivery_state = 'queued'`,
    );

    const claimed = [];
    for (const msg of rows) {
      const res = upd.run(now, claimOwner, msg.msg_id);
      if (res.changes === 1) {
        const fromPeer = getPeer(db, msg.from_peer_id);
        const thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(msg.thread_id);
        claimed.push({
          msg: { ...msg, delivery_state: 'delivered_channel', delivered_at: now },
          fromPeer,
          toPeer: peer,
          thread,
        });
      }
    }
    return claimed;
  });
}

/**
 * Catch-up safeguard for `Stop` hooks: finds recent `kind='request'` messages that were
 * already delivered mid-turn (e.g. via PostToolUse / PreInvocation) while the agent was
 * busy with another task, but remain unacked and unanswered when the agent tries to stop.
 *
 * Strictly reminds AT MOST ONCE per msg_id by stamping `claim_owner = 'stop_reminded'`,
 * preventing infinite Stop loops.
 */
export function claimUnansweredRequestsForStop(
  db,
  paths,
  peerId,
  { maxAgeMs = 30 * 60_000, now = Date.now() } = {},
) {
  if (isPaused(db, paths)) {
    return [];
  }

  return withImmediateTransaction(db, () => {
    const peer = getPeer(db, peerId);
    if (!peer || !peer.joined || peer.run_state === 'dead') {
      return [];
    }

    const cutoff = now - maxAgeMs;
    const rows = db
      .prepare(
        `SELECT m.*
         FROM messages m
         JOIN threads t ON t.thread_id = m.thread_id
         WHERE m.to_peer_id = ?
           AND m.kind = 'request'
           AND m.wake_policy = 'auto'
           AND m.delivery_state IN ('delivered_hook', 'delivered_agentapi', 'delivered_relay', 'delivered_cli', 'delivered_channel')
           AND m.acked_at IS NULL
           AND COALESCE(m.claim_owner, '') != 'stop_reminded'
           AND m.created_at >= ?
           AND t.status = 'open'
           AND NOT EXISTS (
             SELECT 1 FROM messages r
             WHERE r.reply_to = m.msg_id AND r.delivery_state != 'cancelled'
           )
         ORDER BY m.created_at ASC`,
      )
      .all(peerId, cutoff);

    if (rows.length === 0) return [];

    const upd = db.prepare(
      `UPDATE messages
       SET claim_owner = 'stop_reminded'
       WHERE msg_id = ? AND COALESCE(claim_owner, '') != 'stop_reminded' AND acked_at IS NULL`,
    );

    const reminded = [];
    for (const msg of rows) {
      const res = upd.run(msg.msg_id);
      if (res.changes === 1) {
        const fromPeer = getPeer(db, msg.from_peer_id);
        const thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(msg.thread_id);
        reminded.push({
          msg: { ...msg, claim_owner: 'stop_reminded' },
          fromPeer,
          toPeer: peer,
          thread,
        });
      }
    }
    return reminded;
  });
}

function enqueueFailureReceipt(db, paths, failedMsg, reason, now) {
  // Avoid infinite failure loops on already-fyi messages
  if (failedMsg.kind === 'fyi') return;
  try {
    sendMessage(db, paths, {
      fromPeerId: failedMsg.to_peer_id,
      to: failedMsg.from_peer_id,
      message: `[agy-peers delivery failure] Message ${failedMsg.msg_id} could not be delivered after ${failedMsg.attempts} attempt(s): ${reason}`,
      kind: 'fyi',
      threadId: failedMsg.thread_id,
      bypassPause: true,
      bypassJoined: true,
      now,
    });
  } catch {
    // never crash daemon while sending receipt
  }
}

export function sweepExpiredLeases(db, paths, now = Date.now()) {
  const deadLettered = [];
  const requeued = [];

  withImmediateTransaction(db, () => {
    const expired = db
      .prepare(
        `SELECT * FROM messages
         WHERE delivery_state = 'claiming' AND claim_expires_at IS NOT NULL AND claim_expires_at < ?`,
      )
      .all(now);

    for (const msg of expired) {
      if (msg.attempts >= MAX_DELIVERY_ATTEMPTS) {
        const res = db
          .prepare(
            `UPDATE messages
             SET delivery_state = 'dead_letter',
                 claim_owner = NULL,
                 claim_expires_at = NULL,
                 last_error = COALESCE(last_error, 'claim_lease_expired')
             WHERE msg_id = ? AND delivery_state = 'claiming'`,
          )
          .run(msg.msg_id);
        if (res.changes === 1) deadLettered.push(msg);
      } else {
        const backoff = RETRY_BACKOFF_MS[Math.min(msg.attempts - 1, RETRY_BACKOFF_MS.length - 1)] || 2_000;
        const res = db
          .prepare(
            `UPDATE messages
             SET delivery_state = 'queued',
                 claim_owner = NULL,
                 claim_expires_at = NULL,
                 next_attempt_at = ?,
                 last_error = COALESCE(last_error, 'claim_lease_expired')
             WHERE msg_id = ? AND delivery_state = 'claiming'`,
          )
          .run(now + backoff, msg.msg_id);
        if (res.changes === 1) requeued.push(msg.msg_id);
      }
    }
  });

  for (const msg of deadLettered) {
    enqueueFailureReceipt(db, paths, msg, msg.last_error || 'claim_lease_expired', now);
  }
  return { requeued, deadLettered: deadLettered.map((m) => m.msg_id) };
}

export async function reconcilePeers(db, { now = Date.now(), adapters = {} } = {}) {
  const getConv = adapters.getConversation || getConversation;
  const peers = db.prepare("SELECT * FROM peers WHERE run_state != 'dead'").all();
  const updated = [];

  for (const peer of peers) {
    if (peer.runtime === 'agy-app' && (adapters.getConversation || (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN))) {
      const conv = await getConv(peer.native_id);
      if (conv.ok && conv.found === false) {
        markPeerRunState(db, peer.peer_id, 'dead', now);
        updated.push({ peer_id: peer.peer_id, run_state: 'dead' });
        continue;
      }
      if (conv.ok && conv.found === true && conv.archived) {
        markPeerRunState(db, peer.peer_id, 'dead', now);
        updated.push({ peer_id: peer.peer_id, run_state: 'dead', archived: true });
        continue;
      }
      if (conv.ok && conv.found === true && conv.isSideQuestion) {
        if (peer.agent_type !== 'side_question') {
          withImmediateTransaction(db, () => {
            db.prepare(
              "UPDATE peers SET agent_type = 'side_question', updated_at = ? WHERE peer_id = ?",
            ).run(now, peer.peer_id);
          });
          updated.push({ peer_id: peer.peer_id, agent_type: 'side_question' });
        }
        // Fall through to heartbeat staleness check since GetConversation does not return runState for /btw
      } else if (conv.ok && conv.found === true) {
        const nextRunState = conv.runState || peer.run_state;
        const nextTitle = conv.title && conv.title.trim() ? conv.title.trim() : null;
        const stateChanged = Boolean(conv.runState && conv.runState !== peer.run_state);
        const titleChanged = Boolean(nextTitle && nextTitle !== peer.title);
        if (stateChanged || titleChanged) {
          withImmediateTransaction(db, () => {
            db.prepare(
              'UPDATE peers SET run_state = ?, title = COALESCE(?, title), updated_at = ? WHERE peer_id = ?',
            ).run(nextRunState, nextTitle, now, peer.peer_id);
          });
          updated.push({
            peer_id: peer.peer_id,
            ...(stateChanged ? { run_state: nextRunState } : {}),
            ...(titleChanged ? { title: nextTitle } : {}),
          });
        }
        if (conv.runState) continue;
      }
    }

    // Backfill or clean synthetic titles for Claude Code peers from their local JSONL transcript
    if (peer.runtime === 'claude' && peer.cwd && (!peer.title || isSyntheticClaudePrompt(peer.title))) {
      const tPath = claudeTranscriptPathForSession(peer.cwd, peer.native_id);
      const extracted = extractClaudeTranscriptTitle(tPath);
      if (extracted && extracted !== peer.title) {
        withImmediateTransaction(db, () => {
          db.prepare('UPDATE peers SET title = ?, updated_at = ? WHERE peer_id = ?').run(
            extracted,
            now,
            peer.peer_id,
          );
        });
        updated.push({ peer_id: peer.peer_id, title: extracted });
      } else if (!extracted && peer.title && isSyntheticClaudePrompt(peer.title)) {
        withImmediateTransaction(db, () => {
          db.prepare('UPDATE peers SET title = NULL, updated_at = ? WHERE peer_id = ?').run(now, peer.peer_id);
        });
        updated.push({ peer_id: peer.peer_id, title: null });
      }
    }

    // Fallback staleness check: running peer with no heartbeat for > 2 min -> idle
    if (peer.run_state === 'running' && now - peer.last_heartbeat_at > STALE_RUNNING_MS) {
      markPeerRunState(db, peer.peer_id, 'idle', now);
      updated.push({ peer_id: peer.peer_id, run_state: 'idle' });
    }
  }

  // Reap channel bindings whose host Claude PID died unexpectedly (e.g. SIGKILL)
  const reapedBindings = reapDeadChannelBindings(db, {
    isPidAlive: adapters.isPidAlive || null,
    now,
  });
  for (const row of reapedBindings) {
    updated.push({ peer_id: row.peer_id, wake_capability: 'hook_only', dead_host_pid: row.host_pid });
  }

  return { checked: peers.length, updated };
}

export async function deliverOneTick(
  db,
  paths,
  {
    now = Date.now(),
    claimOwner = `daemon:${process.pid}`,
    graceMs = RUNNING_GRACE_MS,
    leaseMs = CLAIM_LEASE_MS,
    adapters = {},
  } = {},
) {
  if (isPaused(db, paths)) {
    return { paused: true, delivered: [], deferred: [], failed: [] };
  }

  const sweep = sweepExpiredLeases(db, paths, now);
  const deliverApp = adapters.deliverAgentApi || deliverAgentApi;
  const deliverCli = adapters.deliverCliResume || deliverCliResume;
  const getConv = adapters.getConversation || getConversation;
  const notifyClaude = adapters.notifyClaudePending || notifyClaudePending;

  const candidates = db
    .prepare(
      `SELECT m.*, p.runtime AS to_runtime, p.agent_type AS to_agent_type,
              p.native_id AS to_native_id, p.alias AS to_alias,
              p.parent_peer_id AS to_parent_peer_id, p.cwd AS to_cwd,
              p.run_state AS to_run_state, p.wake_capability AS to_wake_capability,
              p.joined AS to_joined
       FROM messages m
       JOIN peers p ON p.peer_id = m.to_peer_id
       WHERE m.delivery_state = 'queued'
         AND m.wake_policy = 'auto'
         AND m.next_attempt_at <= ?
         AND p.joined = 1
         AND p.run_state != 'dead'
       ORDER BY m.created_at ASC
       LIMIT 20`,
    )
    .all(now);

  const delivered = [];
  const deferred = [];
  const failed = [];

  for (const cand of candidates) {
    // Claude Code peers are delivered either by their own claude/channel MCP server or via hooks.
    if (cand.to_wake_capability === 'claude_channel') {
      deferred.push({ msg_id: cand.msg_id, reason: 'claude_channel_owned' });
      continue;
    }
    if (cand.to_wake_capability === 'hook_only' || cand.to_runtime === 'claude') {
      const fromPeer = getPeer(db, cand.from_peer_id);
      notifyClaude({
        msgId: cand.msg_id,
        fromAlias: fromPeer?.alias || cand.from_peer_id,
        toAlias: cand.to_alias || cand.to_peer_id,
      });
      deferred.push({ msg_id: cand.msg_id, reason: 'hook_only' });
      continue;
    }

    // Optionally refresh Antigravity App run_state before grace-window check
    let effectiveRunState = cand.to_run_state;
    if (cand.to_runtime === 'agy-app' && (adapters.getConversation || (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN))) {
      const conv = await getConv(cand.to_native_id);
      if (conv.ok && conv.found === false) {
        markPeerRunState(db, cand.to_peer_id, 'dead', now);
        // Atomically claim & dead-letter
        const claimedDead = withImmediateTransaction(db, () => {
          const r = db
            .prepare(
              `UPDATE messages
               SET delivery_state = 'dead_letter',
                   attempts = attempts + 1,
                   last_error = 'recipient_conversation_not_found'
               WHERE msg_id = ? AND delivery_state = 'queued'`,
            )
            .run(cand.msg_id);
          return r.changes === 1;
        });
        if (claimedDead) {
          enqueueFailureReceipt(db, paths, { ...cand, attempts: cand.attempts + 1 }, 'recipient_conversation_not_found', now);
          failed.push({ msg_id: cand.msg_id, state: 'dead_letter', error: 'recipient_conversation_not_found' });
        }
        continue;
      }
      if (conv.ok && conv.found === true && conv.runState) {
        effectiveRunState = conv.runState;
        if (conv.runState !== cand.to_run_state) {
          markPeerRunState(db, cand.to_peer_id, conv.runState, now);
        }
      }
    }

    // 3-second running grace window: let the recipient's fast-path hook claim first!
    if (effectiveRunState === 'running' && now - cand.created_at < graceMs) {
      deferred.push({ msg_id: cand.msg_id, reason: 'running_grace_window' });
      continue;
    }

    // Atomic lease claim: queued -> claiming
    const claimed = withImmediateTransaction(db, () => {
      // Double-check pause and recipient joined inside transaction
      if (isPaused(db, paths)) return null;
      const freshPeer = getPeer(db, cand.to_peer_id);
      if (!freshPeer || !freshPeer.joined || freshPeer.run_state === 'dead') return null;

      const upd = db
        .prepare(
          `UPDATE messages
           SET delivery_state = 'claiming',
               claim_owner = ?,
               claim_expires_at = ?,
               attempts = attempts + 1
           WHERE msg_id = ? AND delivery_state = 'queued'`,
        )
        .run(claimOwner, now + leaseMs, cand.msg_id);
      if (upd.changes !== 1) return null;

      const freshMsg = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(cand.msg_id);
      const fromPeer = getPeer(db, freshMsg.from_peer_id);
      const thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(freshMsg.thread_id);
      return { msg: freshMsg, fromPeer, toPeer: freshPeer, thread };
    });

    if (!claimed) {
      deferred.push({ msg_id: cand.msg_id, reason: 'already_claimed' });
      continue;
    }

    const { msg, fromPeer, toPeer, thread } = claimed;
    const envelope = formatPeerMessage({ msg, fromPeer, toPeer, thread });
    const titlePreview = String(msg.body || '').replace(/\s+/g, ' ').trim().slice(0, 72);
    const title = `[agy-peers] @${fromPeer?.alias || msg.from_peer_id}: ${titlePreview}`;

    let result;
    if (toPeer.runtime === 'agy-app') {
      if (toPeer.wake_capability === 'parent_relay' && toPeer.parent_peer_id) {
        result = await tryParentRelay({ msg, fromPeer, toPeer, thread, db, deliverApp });
      } else {
        result = await deliverApp({ nativeId: toPeer.native_id, title, envelope });
        // Automatic Parent Relay fallback for subagents if direct agentapi fails
        if (!result.ok && toPeer.agent_type === 'subagent' && toPeer.parent_peer_id) {
          const relayRes = await tryParentRelay({ msg, fromPeer, toPeer, thread, db, deliverApp });
          if (relayRes.ok) {
            result = relayRes;
          }
        }
      }
    } else if (toPeer.runtime === 'agy-cli') {
      result = await deliverCli({ nativeId: toPeer.native_id, envelope, cwd: toPeer.cwd });
    } else {
      result = { ok: false, permanent: false, error: `unsupported_runtime:${toPeer.runtime}` };
    }

    if (result.ok) {
      const finalState = result.mode || 'delivered_agentapi';
      withImmediateTransaction(db, () => {
        db.prepare(
          `UPDATE messages
           SET delivery_state = ?,
               delivered_at = ?,
               claim_owner = NULL,
               claim_expires_at = NULL,
               last_error = NULL
           WHERE msg_id = ? AND delivery_state = 'claiming' AND claim_owner = ?`,
        ).run(finalState, now, msg.msg_id, claimOwner);
      });
      delivered.push({ msg_id: msg.msg_id, delivery_state: finalState });
    } else {
      const exhausted = result.permanent || msg.attempts >= MAX_DELIVERY_ATTEMPTS;
      const errText = String(result.error || 'delivery_failed').slice(0, 1000);
      if (exhausted) {
        withImmediateTransaction(db, () => {
          db.prepare(
            `UPDATE messages
             SET delivery_state = 'dead_letter',
                 claim_owner = NULL,
                 claim_expires_at = NULL,
                 last_error = ?
             WHERE msg_id = ? AND delivery_state = 'claiming' AND claim_owner = ?`,
          ).run(errText, msg.msg_id, claimOwner);
        });
        enqueueFailureReceipt(db, paths, msg, errText, now);
        failed.push({ msg_id: msg.msg_id, state: 'dead_letter', error: errText });
      } else {
        const backoff = RETRY_BACKOFF_MS[Math.min(msg.attempts - 1, RETRY_BACKOFF_MS.length - 1)] || 2_000;
        withImmediateTransaction(db, () => {
          db.prepare(
            `UPDATE messages
             SET delivery_state = 'queued',
                 claim_owner = NULL,
                 claim_expires_at = NULL,
                 next_attempt_at = ?,
                 last_error = ?
             WHERE msg_id = ? AND delivery_state = 'claiming' AND claim_owner = ?`,
          ).run(now + backoff, errText, msg.msg_id, claimOwner);
        });
        failed.push({ msg_id: msg.msg_id, state: 'retry_queued', backoff_ms: backoff, error: errText });
      }
    }
  }

  return { paused: false, sweep, delivered, deferred, failed };
}

async function tryParentRelay({ msg, fromPeer, toPeer, thread, db, deliverApp }) {
  const parent = getPeer(db, toPeer.parent_peer_id);
  if (!parent || parent.run_state === 'dead' || parent.runtime !== 'agy-app') {
    return { ok: false, permanent: false, error: 'parent_relay_unavailable' };
  }
  const relayEnvelope = formatRelayMessage({ msg, fromPeer, toPeer, thread });
  const res = await deliverApp({
    nativeId: parent.native_id,
    title: `[agy-peers] Relay to @${toPeer.alias || toPeer.native_id}`,
    envelope: relayEnvelope,
  });
  if (res.ok) {
    return { ...res, mode: 'delivered_relay' };
  }
  return res;
}

export async function runDaemon({
  once = false,
  pollMs = DAEMON_POLL_MS,
  reconcileMs = RECONCILE_INTERVAL_MS,
  overrideHome = null,
  asJson = false,
  adapters = {},
} = {}) {
  const { db, paths } = openDb(overrideHome);
  let running = true;
  let lastReconcile = 0;

  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    do {
      const now = Date.now();
      const tick = await deliverOneTick(db, paths, { now, adapters });
      if (now - lastReconcile >= reconcileMs) {
        await reconcilePeers(db, { now, adapters });
        lastReconcile = now;
      }
      if (once) {
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ ok: true, tick }, null, 2)}\n`);
        }
        return tick;
      }
      if (tick.delivered.length > 0 || tick.failed.length > 0) {
        process.stderr.write(
          `[agy-peers-daemon] delivered=${tick.delivered.length} failed=${tick.failed.length} deferred=${tick.deferred.length}\n`,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    } while (running);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
  }
}
