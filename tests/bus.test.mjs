import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  awaitReply,
  cancelMessage,
  getThreadStatus,
  pauseBus,
  readInbox,
  replyMessage,
  resumeBus,
  sendMessage,
} from '../lib/bus.mjs';
import { openDb } from '../lib/db.mjs';
import { joinBus, leaveBus, listPeers, registerOrTouchPeer } from '../lib/peers.mjs';

function makeHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-bus-'));
  const { db, paths } = openDb(tmp);
  const cleanup = () => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  return { db, paths, cleanup };
}

test('/btw side_question opt-in is strictly enforced per tab', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const main = registerOrTouchPeer(db, {
      nativeId: 'main-1',
      runtime: 'agy-app',
      agentType: 'main',
      alias: 'main-a',
      runState: 'idle',
    });
    const btw1 = registerOrTouchPeer(db, {
      nativeId: 'btw-1',
      runtime: 'agy-app',
      agentType: 'side_question',
      parentPeerId: main.peer_id,
      alias: 'btw-tab-1',
      runState: 'idle',
    });
    const btw2 = registerOrTouchPeer(db, {
      nativeId: 'btw-2',
      runtime: 'agy-app',
      agentType: 'side_question',
      parentPeerId: main.peer_id,
      alias: 'btw-tab-2',
      runState: 'idle',
    });

    assert.equal(btw1.joined, false);
    assert.equal(btw2.joined, false);

    // Hidden from default listPeers
    const visibleBefore = listPeers(db);
    assert.deepEqual(
      visibleBefore.map((p) => p.alias),
      ['main-a'],
    );
    const allBefore = listPeers(db, { includeUnjoined: true });
    assert.equal(allBefore.length, 3);

    // Outbound from unjoined /btw refused
    const outBlocked = sendMessage(db, paths, {
      fromPeerId: btw1.peer_id,
      to: '@main-a',
      message: 'Should fail',
    });
    assert.equal(outBlocked.ok, false);
    assert.equal(outBlocked.error, 'not_joined');

    // Inbound to unjoined /btw refused
    const inBlocked = sendMessage(db, paths, {
      fromPeerId: main.peer_id,
      to: '@btw-tab-1',
      message: 'Should fail',
    });
    assert.equal(inBlocked.ok, false);
    assert.equal(inBlocked.error, 'recipient_not_joined');

    // Opt in ONLY btw1
    const joined = joinBus(db, btw1.peer_id, { purpose: 'Read-only review' });
    assert.equal(joined.ok, true);
    assert.equal(joined.peer.joined, true);

    // Touching btw1 again preserves joined=true; touching btw2 preserves joined=false
    const touched1 = registerOrTouchPeer(db, {
      nativeId: 'btw-1',
      runtime: 'agy-app',
      agentType: 'side_question',
      runState: 'running',
    });
    const touched2 = registerOrTouchPeer(db, {
      nativeId: 'btw-2',
      runtime: 'agy-app',
      agentType: 'side_question',
      runState: 'running',
    });
    assert.equal(touched1.joined, true);
    assert.equal(touched2.joined, false);

    // btw1 can now exchange messages; btw2 is STILL blocked
    const okSend = sendMessage(db, paths, {
      fromPeerId: main.peer_id,
      to: '@btw-tab-1',
      message: 'Hello opted-in btw1',
    });
    assert.equal(okSend.ok, true);

    const stillBlocked = sendMessage(db, paths, {
      fromPeerId: main.peer_id,
      to: '@btw-tab-2',
      message: 'Hello unjoined btw2',
    });
    assert.equal(stillBlocked.ok, false);
    assert.equal(stillBlocked.error, 'recipient_not_joined');

    // Opt out btw1 -> immediately blocked again
    leaveBus(db, btw1.peer_id);
    const afterLeave = sendMessage(db, paths, {
      fromPeerId: btw1.peer_id,
      to: '@main-a',
      message: 'After leave',
    });
    assert.equal(afterLeave.ok, false);
    assert.equal(afterLeave.error, 'not_joined');
  } finally {
    cleanup();
  }
});

test('hop budget caps waking ping-pong, fyi forces passive, dedupe works, and pause kills sends', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alpha', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'beta', runState: 'idle' });
    let t = 1_700_000_000_000;

    // 1. Send with maxHops = 2
    const m1 = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@beta',
      message: 'Hop 1 question',
      maxHops: 2,
      now: t,
    });
    assert.equal(m1.ok, true);
    assert.equal(m1.hops, '1/2');
    assert.equal(m1.wake_policy, 'auto');

    // 2. Dedupe exact same send within 60s
    const dup = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@beta',
      message: 'Hop 1 question',
      maxHops: 2,
      now: t + 10_000,
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.msg_id, m1.msg_id);

    // 3. Hop 2 reply succeeds and exhausts budget
    const m2 = replyMessage(db, paths, {
      fromPeerId: b.peer_id,
      msgId: m1.msg_id,
      message: 'Hop 2 answer',
      now: t + 20_000,
    });
    assert.equal(m2.ok, true);
    assert.equal(m2.hops, '2/2');
    assert.equal(m2.thread_status, 'budget_exhausted');

    // 4. Hop 3 waking reply is refused
    const m3 = replyMessage(db, paths, {
      fromPeerId: a.peer_id,
      msgId: m2.msg_id,
      message: 'Hop 3 should fail',
      now: t + 30_000,
    });
    assert.equal(m3.ok, false);
    assert.equal(m3.error, 'hop_budget_exhausted');

    // 5. Passive fyi is still allowed and forces wake_policy=passive without adding hops
    const fyi = replyMessage(db, paths, {
      fromPeerId: a.peer_id,
      msgId: m2.msg_id,
      message: 'FYI noted',
      kind: 'fyi',
      wakePolicy: 'auto', // must be overridden to passive!
      now: t + 31_000,
    });
    assert.equal(fyi.ok, true);
    assert.equal(fyi.wake_policy, 'passive');
    assert.equal(fyi.hops, '2/2');

    // 6. Operator extends thread -> waking reply succeeds again
    const ext = getThreadStatus(db, { threadId: m1.thread_id, extendBy: 2, now: t + 32_000 });
    assert.equal(ext.ok, true);
    assert.equal(ext.thread.status, 'open');
    assert.equal(ext.thread.max_hops, 4);

    const m4 = replyMessage(db, paths, {
      fromPeerId: a.peer_id,
      msgId: m2.msg_id,
      message: 'Hop 3 after extend',
      now: t + 33_000,
    });
    assert.equal(m4.ok, true);
    assert.equal(m4.hops, '3/4');

    // 7. Global pause kill switch blocks sends immediately
    pauseBus(db, paths, 'emergency test');
    assert.equal(fs.existsSync(paths.pauseFile), true);
    const pausedRes = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@beta',
      message: 'Blocked by pause',
      now: t + 35_000,
    });
    assert.equal(pausedRes.ok, false);
    assert.equal(pausedRes.error, 'bus_paused');

    resumeBus(db, paths);
    assert.equal(fs.existsSync(paths.pauseFile), false);
  } finally {
    cleanup();
  }
});

test('wake rate limit (8 per 5 min) and >8KB attachment spill work accurately', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'sender', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'receiver', runState: 'idle' });
    const base = 1_700_000_000_000;

    // Test >8KB spill on message 1
    const big = 'X'.repeat(10_000);
    const rBig = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@receiver',
      message: big,
      now: base,
    });
    assert.equal(rBig.ok, true);
    assert.equal(rBig.spilled, true);
    assert.ok(fs.existsSync(rBig.attachment_path));
    assert.equal(fs.statSync(rBig.attachment_path).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(rBig.attachment_path, 'utf8'), big);

    // Send 7 more distinct auto-wake messages (total 8)
    for (let i = 2; i <= 8; i++) {
      const r = sendMessage(db, paths, {
        fromPeerId: a.peer_id,
        to: '@receiver',
        message: `Wake message #${i}`,
        now: base + i * 1000,
      });
      assert.equal(r.ok, true, `wake #${i} should succeed`);
    }

    // 9th auto-wake within 5 minutes is refused
    const r9 = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@receiver',
      message: 'Wake message #9',
      now: base + 9000,
    });
    assert.equal(r9.ok, false);
    assert.equal(r9.error, 'rate_limit_exceeded');

    // Passive fyi still succeeds during wake rate limit
    const rFyi = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@receiver',
      message: 'Passive note',
      kind: 'fyi',
      now: base + 9500,
    });
    assert.equal(rFyi.ok, true);

    // After 5 minutes window rolls over, auto-wake succeeds again
    const rAfter = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@receiver',
      message: 'Wake after window',
      now: base + 301_000,
    });
    assert.equal(rAfter.ok, true);
  } finally {
    cleanup();
  }
});

test('awaitReply returns replied message promptly and pending_async on timeout', async () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alice', runState: 'running' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'bob', runState: 'running' });
    const req = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@bob',
      message: 'Ping?',
    });
    assert.equal(req.ok, true);

    // Timeout cleanly when no reply arrives
    const timedOut = await awaitReply(db, {
      peerId: a.peer_id,
      msgId: req.msg_id,
      timeoutSeconds: 1,
      pollIntervalMs: 50,
    });
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.status, 'pending_async');

    // Reply arrives asynchronously while awaiting
    setTimeout(() => {
      replyMessage(db, paths, {
        fromPeerId: b.peer_id,
        msgId: req.msg_id,
        message: 'Pong!',
      });
    }, 80);

    const got = await awaitReply(db, {
      peerId: a.peer_id,
      msgId: req.msg_id,
      timeoutSeconds: 2,
      pollIntervalMs: 30,
    });
    assert.equal(got.ok, true);
    assert.equal(got.status, 'replied');
    assert.equal(got.message.body, 'Pong!');
    assert.equal(got.message.delivery_state, 'acked');

    // Inbox unread count for alice is now 0 since awaitReply acked it
    const inbox = readInbox(db, { peerId: a.peer_id, unreadOnly: true });
    assert.equal(inbox.count, 0);
  } finally {
    cleanup();
  }
});

test('cancelMessage retracts queued messages atomically, refunds hop & wake slot, and rejects non-sender or already delivered', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alice', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'bob', runState: 'idle' });

    const m1 = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@bob', message: 'Wrong peer!', maxHops: 1 });
    assert.equal(m1.ok, true);
    assert.equal(m1.thread_status, 'budget_exhausted');

    // Recipient cannot cancel sender's message
    const wrongCaller = cancelMessage(db, { peerId: b.peer_id, msgId: m1.msg_id });
    assert.equal(wrongCaller.ok, false);
    assert.equal(wrongCaller.error, 'not_sender');

    // Sender cancels queued message -> refunds hop and reopens thread
    const cancelled = cancelMessage(db, { peerId: a.peer_id, msgId: m1.msg_id });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.delivery_state, 'cancelled');
    assert.equal(cancelled.refunded_hop, true);

    const ts = getThreadStatus(db, { threadId: m1.thread_id });
    assert.equal(ts.thread.hop_count, 0);
    assert.equal(ts.thread.status, 'open');

    // Cancelled message does not appear in unread inbox
    assert.equal(readInbox(db, { peerId: b.peer_id, unreadOnly: true }).count, 0);

    // Re-sending the exact same text within 60s succeeds (not blocked by dedupe of cancelled msg)
    const m2 = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@bob', message: 'Wrong peer!', threadId: m1.thread_id });
    assert.equal(m2.ok, true);
    assert.equal(m2.deduplicated, false);

    // Once delivered, cancel returns already_delivered honestly
    db.prepare("UPDATE messages SET delivery_state = 'delivered_hook' WHERE msg_id = ?").run(m2.msg_id);
    const tooLate = cancelMessage(db, { peerId: a.peer_id, msgId: m2.msg_id });
    assert.equal(tooLate.ok, false);
    assert.equal(tooLate.error, 'already_delivered');
    assert.equal(tooLate.delivery_state, 'delivered_hook');
  } finally {
    cleanup();
  }
});

test('replyMessage promotes first reply to an unanswered request from fyi to waking reply, while reply-to-reply fyi stays passive', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alice', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'claude', alias: 'claude-b', runState: 'running' });

    const req = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@claude-b', message: 'Ping!', kind: 'request' });
    assert.equal(req.ok, true);

    // Claude replies with kind="fyi" to an unanswered request -> auto-promoted to waking reply!
    const rep1 = replyMessage(db, paths, { fromPeerId: b.peer_id, msgId: req.msg_id, message: 'Hi back!', kind: 'fyi' });
    assert.equal(rep1.ok, true);
    assert.equal(rep1.kind, 'reply');
    assert.equal(rep1.wake_policy, 'auto');
    assert.equal(rep1.promoted_from_fyi, true);

    // Replying with kind="fyi" to a reply stays passive (anti-loop preserved)
    const rep2 = replyMessage(db, paths, { fromPeerId: a.peer_id, msgId: rep1.msg_id, message: 'Noted', kind: 'fyi' });
    assert.equal(rep2.ok, true);
    assert.equal(rep2.kind, 'fyi');
    assert.equal(rep2.wake_policy, 'passive');
  } finally {
    cleanup();
  }
});

test('multi-conversation project disambiguation: short-ID auto-aliases + hard ambiguous_target refusal', () => {
  const { db, paths, cleanup } = makeHarness();
  try {
    const sender = registerOrTouchPeer(db, {
      nativeId: 'sender-1',
      runtime: 'agy-app',
      alias: 'caller',
      cwd: '/tmp/caller-repo',
      runState: 'running',
    });

    // Register 2 auto-aliased conversations in the SAME project /tmp/my-app
    const p1 = registerOrTouchPeer(db, {
      nativeId: 'aaaa1111',
      runtime: 'agy-app',
      cwd: '/tmp/my-app',
      title: 'Auth refactor',
      runState: 'idle',
      now: 1_700_000_000_000,
    });
    const p2 = registerOrTouchPeer(db, {
      nativeId: 'bbbb2222',
      runtime: 'agy-app',
      cwd: '/tmp/my-app',
      title: 'Disk scan report',
      runState: 'running',
      now: 1_700_000_010_000,
    });

    // Auto-aliases include 4-char ID suffix so neither squats on bare "my-app"
    assert.equal(p1.alias, 'my-app-aaaa');
    assert.equal(p2.alias, 'my-app-bbbb');

    // Sending to bare project name "my-app" or "@my-app" is mechanically refused with candidates!
    const ambig = sendMessage(db, paths, { fromPeerId: sender.peer_id, to: 'my-app', message: 'Hello?' });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.error, 'ambiguous_target');
    assert.equal(ambig.project, 'my-app');
    assert.equal(ambig.candidates.length, 2);
    assert.equal(ambig.candidates[0].alias, '@my-app-bbbb'); // running/most-recent first

    // Targeting a specific short-ID alias or exact peer_id succeeds cleanly!
    const exact = sendMessage(db, paths, { fromPeerId: sender.peer_id, to: '@my-app-bbbb', message: 'Hi bbbb!' });
    assert.equal(exact.ok, true);
    assert.equal(exact.to_peer_id, p2.peer_id);

    // Legacy DB case: an old auto-assigned alias (alias_custom=0) squatting on bare project name
    // is ALSO refused when >1 peer exists in that project!
    db.prepare('UPDATE peers SET alias = ?, alias_custom = 0 WHERE peer_id = ?').run('my-app', p1.peer_id);
    const legacyAmbig = sendMessage(db, paths, { fromPeerId: sender.peer_id, to: '@my-app', message: 'Legacy?' });
    assert.equal(legacyAmbig.ok, false);
    assert.equal(legacyAmbig.error, 'ambiguous_target');

    // Single-peer project resolves cleanly by bare project name
    const solo = registerOrTouchPeer(db, {
      nativeId: 'cccc3333',
      runtime: 'agy-app',
      cwd: '/tmp/solo-repo',
      title: 'Solo task',
      runState: 'idle',
    });
    const soloSend = sendMessage(db, paths, { fromPeerId: sender.peer_id, to: 'solo-repo', message: 'Hi solo!' });
    assert.equal(soloSend.ok, true);
    assert.equal(soloSend.to_peer_id, solo.peer_id);
  } finally {
    cleanup();
  }
});
