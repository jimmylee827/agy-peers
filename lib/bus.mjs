import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  DEDUPE_WINDOW_MS,
  DEFAULT_MAX_HOPS,
  HARD_MAX_HOPS,
  WAKE_RATE_LIMIT,
  WAKE_RATE_WINDOW_MS,
} from './config.mjs';
import { getControl, makeId, setControl, withImmediateTransaction } from './db.mjs';
import { spillIfNeeded } from './envelope.mjs';
import { getPeer, resolvePeerTarget } from './peers.mjs';

export function getPauseState(db, paths) {
  const filePaused = Boolean(paths?.pauseFile && fs.existsSync(paths.pauseFile));
  const dbPaused = getControl(db, 'paused', '0') === '1';
  const paused = filePaused || dbPaused;
  let reason = getControl(db, 'pause_reason', '') || '';
  if (filePaused && !reason) {
    try {
      reason = fs.readFileSync(paths.pauseFile, 'utf8').trim();
    } catch {
      reason = 'PAUSED file present';
    }
  }
  return {
    paused,
    file_paused: filePaused,
    db_paused: dbPaused,
    reason: paused ? reason || 'paused by operator' : '',
  };
}

export function isPaused(db, paths) {
  return getPauseState(db, paths).paused;
}

export function pauseBus(db, paths, reason = 'paused by operator', now = Date.now()) {
  withImmediateTransaction(db, () => {
    setControl(db, 'paused', '1', now);
    setControl(db, 'pause_reason', reason || 'paused by operator', now);
  });
  if (paths?.pauseFile) {
    fs.writeFileSync(paths.pauseFile, `${reason || 'paused by operator'}\n`, { mode: 0o600 });
  }
  return getPauseState(db, paths);
}

export function resumeBus(db, paths, now = Date.now()) {
  withImmediateTransaction(db, () => {
    setControl(db, 'paused', '0', now);
    setControl(db, 'pause_reason', '', now);
  });
  if (paths?.pauseFile && fs.existsSync(paths.pauseFile)) {
    fs.unlinkSync(paths.pauseFile);
  }
  return getPauseState(db, paths);
}

function computeContentHash({ fromPeerId, toPeerId, threadKey, kind, rawBody }) {
  return crypto
    .createHash('sha256')
    .update(`${fromPeerId}\0${toPeerId}\0${threadKey}\0${kind}\0${rawBody}`)
    .digest('hex');
}

function deriveDeliveryPlan(recipient, wakePolicy) {
  if (wakePolicy === 'passive') return 'passive_inbox';
  if (recipient.wake_capability === 'claude_channel') return 'claude_channel_push';
  if (recipient.run_state === 'running') return 'hook_fast_path';
  if (recipient.runtime === 'agy-app') {
    return recipient.wake_capability === 'parent_relay' ? 'parent_relay' : 'agentapi_wake';
  }
  if (recipient.runtime === 'agy-cli') {
    return recipient.wake_capability === 'cli_resume' ? 'cli_resume' : 'queued_until_active';
  }
  return 'queued_until_active';
}

export function sendMessage(
  db,
  paths,
  {
    fromPeerId,
    to,
    message,
    kind = 'request',
    threadId = null,
    replyTo = null,
    maxHops = DEFAULT_MAX_HOPS,
    wakePolicy = null,
    subject = null,
    bypassPause = false,
    bypassJoined = false,
    now = Date.now(),
  },
) {
  if (!message || typeof message !== 'string' || message.trim() === '') {
    return { ok: false, error: 'empty_message' };
  }
  if (!['request', 'reply', 'fyi'].includes(kind)) {
    return { ok: false, error: 'invalid_kind', allowed: ['request', 'reply', 'fyi'] };
  }
  if (!bypassPause && isPaused(db, paths)) {
    const ps = getPauseState(db, paths);
    return { ok: false, error: 'bus_paused', reason: ps.reason };
  }

  // fyi ALWAYS forces passive wake_policy
  const effectiveWakePolicy =
    kind === 'fyi' ? 'passive' : wakePolicy === 'passive' ? 'passive' : 'auto';

  return withImmediateTransaction(db, () => {
    const sender = getPeer(db, fromPeerId);
    if (!sender) {
      return { ok: false, error: 'sender_not_registered', peer_id: fromPeerId };
    }
    if (!bypassJoined && !sender.joined) {
      return {
        ok: false,
        error: 'not_joined',
        peer_id: sender.peer_id,
        agent_type: sender.agent_type,
        hint: 'This conversation has not opted into the peer bus. Ask the user or call bus_join() first.',
      };
    }

    const resolved = resolvePeerTarget(db, to);
    if (!resolved.ok) {
      return resolved;
    }
    const recipient = resolved.peer;

    if (recipient.peer_id === sender.peer_id) {
      return { ok: false, error: 'cannot_message_self' };
    }
    if (!bypassJoined && !recipient.joined) {
      return {
        ok: false,
        error: 'recipient_not_joined',
        to_peer_id: recipient.peer_id,
        to_alias: recipient.alias,
        hint: 'Recipient has not opted into the peer bus (e.g., an unjoined /btw Side Question tab).',
      };
    }
    if (recipient.run_state === 'dead') {
      return {
        ok: false,
        error: 'recipient_dead',
        to_peer_id: recipient.peer_id,
        to_alias: recipient.alias,
      };
    }

    // Validate reply_to if provided
    let effectiveThreadId = threadId || null;
    if (replyTo) {
      const parentMsg = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(replyTo);
      if (!parentMsg) {
        return { ok: false, error: 'reply_to_not_found', reply_to: replyTo };
      }
      if (effectiveThreadId && effectiveThreadId !== parentMsg.thread_id) {
        return { ok: false, error: 'thread_mismatch' };
      }
      effectiveThreadId = parentMsg.thread_id;
      // Ack the replied-to message if addressed to the sender
      if (parentMsg.to_peer_id === sender.peer_id && parentMsg.delivery_state !== 'acked') {
        db.prepare(
          "UPDATE messages SET delivery_state = 'acked', acked_at = COALESCE(acked_at, ?) WHERE msg_id = ?",
        ).run(now, replyTo);
      }
    }

    // 60s content-hash dedupe check BEFORE incrementing hop count or rate limit
    const threadKey = effectiveThreadId || '__new__';
    const contentHash = computeContentHash({
      fromPeerId: sender.peer_id,
      toPeerId: recipient.peer_id,
      threadKey,
      kind,
      rawBody: message,
    });
    const dup = db
      .prepare(
        `SELECT msg_id, thread_id, delivery_state, created_at
         FROM messages
         WHERE content_hash = ? AND created_at >= ? AND delivery_state != 'cancelled'
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(contentHash, now - DEDUPE_WINDOW_MS);
    if (dup) {
      const dupThread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(dup.thread_id);
      return {
        ok: true,
        deduplicated: true,
        msg_id: dup.msg_id,
        thread_id: dup.thread_id,
        to_peer_id: recipient.peer_id,
        to_alias: recipient.alias,
        kind,
        wake_policy: effectiveWakePolicy,
        delivery_state: dup.delivery_state,
        delivery_plan: deriveDeliveryPlan(recipient, effectiveWakePolicy),
        hops: dupThread ? `${dupThread.hop_count}/${dupThread.max_hops}` : null,
      };
    }

    // Load or create thread
    let thread;
    if (effectiveThreadId) {
      thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(effectiveThreadId);
      if (!thread) {
        return { ok: false, error: 'thread_not_found', thread_id: effectiveThreadId };
      }
      if (thread.status === 'closed' || thread.status === 'paused') {
        return { ok: false, error: `thread_${thread.status}`, thread_id: thread.thread_id };
      }
      if (kind !== 'fyi' && thread.status === 'budget_exhausted') {
        return {
          ok: false,
          error: 'hop_budget_exhausted',
          thread_id: thread.thread_id,
          hop_count: thread.hop_count,
          max_hops: thread.max_hops,
          hint: 'Thread reached its hop cap. A human can run `agy-peers thread extend <thread_id> <n>` to allow more hops.',
        };
      }
      if (kind !== 'fyi' && thread.hop_count >= thread.max_hops) {
        db.prepare("UPDATE threads SET status = 'budget_exhausted', updated_at = ? WHERE thread_id = ?").run(
          now,
          thread.thread_id,
        );
        return {
          ok: false,
          error: 'hop_budget_exhausted',
          thread_id: thread.thread_id,
          hop_count: thread.hop_count,
          max_hops: thread.max_hops,
        };
      }
    } else {
      effectiveThreadId = makeId('thr', now);
      const clampedMaxHops = Math.max(
        1,
        Math.min(HARD_MAX_HOPS, Number.isFinite(Number(maxHops)) ? Math.floor(Number(maxHops)) : DEFAULT_MAX_HOPS),
      );
      db.prepare(
        `INSERT INTO threads (thread_id, subject, created_by, max_hops, hop_count, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 'open', ?, ?)`,
      ).run(effectiveThreadId, subject ?? null, sender.peer_id, clampedMaxHops, now, now);
      thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(effectiveThreadId);
    }

    // Check rolling 5-min wake rate limit for auto-wake messages
    if (effectiveWakePolicy === 'auto') {
      const windowStart = now - WAKE_RATE_WINDOW_MS;
      db.prepare('DELETE FROM wake_events WHERE created_at < ?').run(windowStart);
      const recent = db
        .prepare('SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM wake_events WHERE to_peer_id = ? AND created_at >= ?')
        .get(recipient.peer_id, windowStart);
      if (recent.cnt >= WAKE_RATE_LIMIT) {
        const retryAfterMs = Math.max(1000, (recent.oldest || now) + WAKE_RATE_WINDOW_MS - now);
        return {
          ok: false,
          error: 'rate_limit_exceeded',
          to_peer_id: recipient.peer_id,
          limit: WAKE_RATE_LIMIT,
          window_ms: WAKE_RATE_WINDOW_MS,
          retry_after_ms: retryAfterMs,
          hint: 'Recipient wake rate limit reached (8 wakes / 5 min). Wait or send with kind="fyi".',
        };
      }
    }

    // Increment hop count for non-fyi messages
    let nextHopCount = thread.hop_count;
    let nextStatus = thread.status;
    if (kind !== 'fyi') {
      nextHopCount = thread.hop_count + 1;
      if (nextHopCount >= thread.max_hops) {
        nextStatus = 'budget_exhausted';
      }
      db.prepare('UPDATE threads SET hop_count = ?, status = ?, updated_at = ? WHERE thread_id = ?').run(
        nextHopCount,
        nextStatus,
        now,
        effectiveThreadId,
      );
    }

    const msgId = makeId('msg', now);
    const spilled = spillIfNeeded(message, msgId, paths.attachmentsDir);

    db.prepare(
      `INSERT INTO messages (
        msg_id, thread_id, reply_to, from_peer_id, to_peer_id,
        kind, wake_policy, body, content_hash, delivery_state,
        attempts, next_attempt_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?)`,
    ).run(
      msgId,
      effectiveThreadId,
      replyTo ?? null,
      sender.peer_id,
      recipient.peer_id,
      kind,
      effectiveWakePolicy,
      spilled.body,
      contentHash,
      now,
    );

    if (effectiveWakePolicy === 'auto') {
      db.prepare('INSERT INTO wake_events (to_peer_id, msg_id, created_at) VALUES (?, ?, ?)').run(
        recipient.peer_id,
        msgId,
        now,
      );
    }

    return {
      ok: true,
      deduplicated: false,
      msg_id: msgId,
      thread_id: effectiveThreadId,
      from_peer_id: sender.peer_id,
      to_peer_id: recipient.peer_id,
      to_alias: recipient.alias,
      kind,
      wake_policy: effectiveWakePolicy,
      delivery_state: 'queued',
      delivery_plan: deriveDeliveryPlan(recipient, effectiveWakePolicy),
      hops: `${nextHopCount}/${thread.max_hops}`,
      thread_status: nextStatus,
      spilled: spilled.spilled,
      attachment_path: spilled.attachmentPath,
    };
  });
}

export function replyMessage(
  db,
  paths,
  { fromPeerId, msgId, message, kind = 'reply', wakePolicy = null, forcePassive = false, now = Date.now() },
) {
  const orig = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(msgId);
  if (!orig) {
    return { ok: false, error: 'message_not_found', msg_id: msgId };
  }
  const targetPeerId = orig.from_peer_id === fromPeerId ? orig.to_peer_id : orig.from_peer_id;

  // Safeguard: when replying to an unanswered `request`, preserve the auto-wake promise
  // even if the model conservatively passed kind="fyi" (unless forcePassive=true).
  let effectiveKind = kind;
  let promotedFromFyi = false;
  if (orig.kind === 'request' && kind === 'fyi' && !forcePassive) {
    const priorReply = db
      .prepare("SELECT 1 FROM messages WHERE reply_to = ? AND delivery_state != 'cancelled' LIMIT 1")
      .get(msgId);
    if (!priorReply) {
      effectiveKind = 'reply';
      promotedFromFyi = true;
    }
  }

  const res = sendMessage(db, paths, {
    fromPeerId,
    to: targetPeerId,
    message,
    kind: effectiveKind,
    threadId: orig.thread_id,
    replyTo: msgId,
    wakePolicy: promotedFromFyi ? 'auto' : wakePolicy,
    now,
  });
  if (res.ok && promotedFromFyi) {
    return { ...res, promoted_from_fyi: true };
  }
  return res;
}

export function cancelMessage(
  db,
  { peerId = null, msgId, allowOperator = false, reason = 'cancelled by sender', now = Date.now() },
) {
  if (!msgId || typeof msgId !== 'string') {
    return { ok: false, error: 'missing_msg_id' };
  }
  return withImmediateTransaction(db, () => {
    const msg = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(msgId);
    if (!msg) {
      return { ok: false, error: 'message_not_found', msg_id: msgId };
    }
    if (!allowOperator && msg.from_peer_id !== peerId) {
      return {
        ok: false,
        error: 'not_sender',
        msg_id: msgId,
        hint: 'Only the sending peer (or a human operator via CLI) can cancel a queued message.',
      };
    }
    if (msg.delivery_state === 'cancelled') {
      return {
        ok: true,
        already_cancelled: true,
        msg_id: msgId,
        thread_id: msg.thread_id,
        delivery_state: 'cancelled',
      };
    }
    if (msg.delivery_state !== 'queued') {
      return {
        ok: false,
        error: 'already_delivered',
        msg_id: msgId,
        thread_id: msg.thread_id,
        delivery_state: msg.delivery_state,
        hint: 'Message is no longer queued and cannot be retracted.',
      };
    }

    const upd = db
      .prepare(
        `UPDATE messages
         SET delivery_state = 'cancelled',
             claim_owner = NULL,
             claim_expires_at = NULL,
             last_error = ?
         WHERE msg_id = ? AND delivery_state = 'queued'`,
      )
      .run(reason, msgId);
    if (upd.changes !== 1) {
      const fresh = db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get(msgId);
      return {
        ok: false,
        error: 'already_delivered',
        msg_id: msgId,
        delivery_state: fresh?.delivery_state || 'unknown',
      };
    }

    // Refund hop budget if this message consumed a hop
    let refundedHop = false;
    if (msg.kind !== 'fyi') {
      const thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(msg.thread_id);
      if (thread && thread.hop_count > 0) {
        const nextHop = Math.max(0, thread.hop_count - 1);
        const nextStatus =
          thread.status === 'budget_exhausted' && nextHop < thread.max_hops ? 'open' : thread.status;
        db.prepare('UPDATE threads SET hop_count = ?, status = ?, updated_at = ? WHERE thread_id = ?').run(
          nextHop,
          nextStatus,
          now,
          msg.thread_id,
        );
        refundedHop = true;
      }
    }

    // Refund rolling wake rate-limit slot
    db.prepare('DELETE FROM wake_events WHERE msg_id = ?').run(msgId);

    return {
      ok: true,
      already_cancelled: false,
      msg_id: msgId,
      thread_id: msg.thread_id,
      delivery_state: 'cancelled',
      refunded_hop: refundedHop,
    };
  });
}

export function readInbox(
  db,
  { peerId, unreadOnly = true, threadId = null, ack = false, limit = 50, now = Date.now() },
) {
  return withImmediateTransaction(db, () => {
    const clauses = ['to_peer_id = ?'];
    const args = [peerId];
    if (unreadOnly) {
      clauses.push("delivery_state NOT IN ('acked', 'dead_letter', 'cancelled')");
    }
    if (threadId) {
      clauses.push('thread_id = ?');
      args.push(threadId);
    }
    args.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    const rows = db
      .prepare(
        `SELECT m.*, p.alias AS from_alias, p.agent_type AS from_type, p.runtime AS from_runtime
         FROM messages m
         LEFT JOIN peers p ON p.peer_id = m.from_peer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY m.created_at ASC
         LIMIT ?`,
      )
      .all(...args);

    if (ack && rows.length > 0) {
      const upd = db.prepare(
        "UPDATE messages SET delivery_state = 'acked', acked_at = COALESCE(acked_at, ?), delivered_at = COALESCE(delivered_at, ?) WHERE msg_id = ?",
      );
      for (const r of rows) {
        upd.run(now, now, r.msg_id);
        r.delivery_state = 'acked';
        r.acked_at = r.acked_at || now;
      }
    }

    return {
      ok: true,
      peer_id: peerId,
      count: rows.length,
      messages: rows,
    };
  });
}

export function countUnread(db, peerId) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM messages
       WHERE to_peer_id = ? AND delivery_state NOT IN ('acked', 'dead_letter', 'cancelled')`,
    )
    .get(peerId);
  return row ? row.cnt : 0;
}

export async function awaitReply(
  db,
  { peerId, msgId = null, threadId = null, timeoutSeconds = 45, pollIntervalMs = 200 },
) {
  let effectiveThreadId = threadId;
  let afterTime = Date.now();
  if (msgId) {
    const orig = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(msgId);
    if (!orig) {
      return { ok: false, error: 'message_not_found', msg_id: msgId };
    }
    effectiveThreadId = orig.thread_id;
    afterTime = orig.created_at;
  }
  if (!effectiveThreadId) {
    return { ok: false, error: 'missing_msg_id_or_thread_id' };
  }

  const clampedSec = Math.max(1, Math.min(240, Number(timeoutSeconds) || 45));
  const deadline = Date.now() + clampedSec * 1000;

  while (true) {
    const reply = db
      .prepare(
        `SELECT m.*, p.alias AS from_alias, p.agent_type AS from_type
         FROM messages m
         LEFT JOIN peers p ON p.peer_id = m.from_peer_id
         WHERE m.thread_id = ? AND m.to_peer_id = ? AND m.created_at >= ?
          AND m.msg_id != COALESCE(?, '') AND m.delivery_state != 'cancelled'
         ORDER BY m.created_at ASC
         LIMIT 1`,
      )
      .get(effectiveThreadId, peerId, afterTime, msgId);

    if (reply) {
      // Mark delivered/acked if still queued so hooks/daemon don't re-deliver the already-received reply
      withImmediateTransaction(db, () => {
        db.prepare(
          `UPDATE messages
           SET delivery_state = 'acked',
               delivered_at = COALESCE(delivered_at, ?),
               acked_at = COALESCE(acked_at, ?)
           WHERE msg_id = ? AND delivery_state IN ('queued', 'delivered_hook', 'delivered_agentapi', 'delivered_relay', 'delivered_cli', 'delivered_channel')`,
        ).run(Date.now(), Date.now(), reply.msg_id);
      });
      reply.delivery_state = 'acked';
      return {
        ok: true,
        status: 'replied',
        thread_id: effectiveThreadId,
        message: reply,
      };
    }

    if (Date.now() >= deadline) {
      return {
        ok: true,
        status: 'pending_async',
        thread_id: effectiveThreadId,
        hint: 'No reply arrived before timeout. You can finish your turn cleanly; you will be woken automatically when the peer replies.',
      };
    }
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(20, deadline - Date.now()))));
  }
}

export function getThreadStatus(db, { threadId, close = false, extendBy = 0, now = Date.now() }) {
  return withImmediateTransaction(db, () => {
    let thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId);
    if (!thread) {
      return { ok: false, error: 'thread_not_found', thread_id: threadId };
    }
    if (extendBy > 0) {
      const nextMax = thread.max_hops + Math.floor(extendBy);
      const nextStatus = thread.status === 'budget_exhausted' ? 'open' : thread.status;
      db.prepare('UPDATE threads SET max_hops = ?, status = ?, updated_at = ? WHERE thread_id = ?').run(
        nextMax,
        nextStatus,
        now,
        threadId,
      );
      thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId);
    }
    if (close) {
      db.prepare("UPDATE threads SET status = 'closed', updated_at = ? WHERE thread_id = ?").run(now, threadId);
      thread = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId);
    }
    const messages = db
      .prepare(
        `SELECT m.*, pf.alias AS from_alias, pt.alias AS to_alias
         FROM messages m
         LEFT JOIN peers pf ON pf.peer_id = m.from_peer_id
         LEFT JOIN peers pt ON pt.peer_id = m.to_peer_id
         WHERE m.thread_id = ?
         ORDER BY m.created_at ASC`,
      )
      .all(threadId);
    return { ok: true, thread, messages };
  });
}

export function listThreads(db, { limit = 50, status = null } = {}) {
  const args = [];
  let where = '';
  if (status) {
    where = 'WHERE status = ?';
    args.push(status);
  }
  args.push(Math.max(1, Math.min(200, Number(limit) || 50)));
  const threads = db
    .prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...args);
  return { ok: true, count: threads.length, threads };
}
