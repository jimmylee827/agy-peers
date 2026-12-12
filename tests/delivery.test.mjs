import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deliverAgentApi, getConversation } from '../lib/adapters/antigravity-app.mjs';
import { deliverCliResume } from '../lib/adapters/antigravity-cli.mjs';
import { pauseBus, readInbox, sendMessage } from '../lib/bus.mjs';
import { openDb } from '../lib/db.mjs';
import {
  claimQueuedForChannel,
  claimQueuedForHook,
  claimUnansweredRequestsForStop,
  deliverOneTick,
  reconcilePeers,
  sweepExpiredLeases,
} from '../lib/delivery.mjs';
import { getPeer, registerOrTouchPeer, setPeerWakeCapability, upsertChannelBinding } from '../lib/peers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGENTAPI = path.join(__dirname, 'fixtures/fake-agentapi.mjs');
const FAKE_AGY = path.join(__dirname, 'fixtures/fake-agy.mjs');

test('deliverOneTick respects 3s running grace window and delivers idle agy-app via agentapi without --as-user', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-deliv-'));
  const logPath = path.join(tmp, 'agentapi.jsonl');
  const { db, paths } = openDb(tmp);

  try {
    const a = registerOrTouchPeer(db, { nativeId: 'main-a', runtime: 'agy-app', alias: 'alpha', runState: 'running' });
    const b = registerOrTouchPeer(db, { nativeId: 'main-b', runtime: 'agy-app', alias: 'beta', runState: 'running' });

    const t0 = 1_700_000_000_000;
    const sent = sendMessage(db, paths, {
      fromPeerId: a.peer_id,
      to: '@beta',
      message: 'Check status',
      now: t0,
    });
    assert.equal(sent.ok, true);

    const adapters = {
      getConversation: async () => ({ ok: true, found: true, runState: 'running' }),
      deliverAgentApi: (opts) =>
        deliverAgentApi({
          ...opts,
          agentapiBin: FAKE_AGENTAPI,
          verifyExists: false,
          env: { ...process.env, FAKE_AGENTAPI_LOG: logPath },
        }),
    };

    // Within 3s grace window for running recipient -> deferred!
    const tick1 = await deliverOneTick(db, paths, { now: t0 + 1_000, adapters });
    assert.equal(tick1.delivered.length, 0);
    assert.equal(tick1.deferred.length, 1);
    assert.equal(tick1.deferred[0].reason, 'running_grace_window');

    // After 3s grace window expires -> delivered via agentapi (no --as-user)
    const tick2 = await deliverOneTick(db, paths, { now: t0 + 3_500, adapters });
    assert.equal(tick2.delivered.length, 1);
    assert.equal(tick2.delivered[0].delivery_state, 'delivered_agentapi');

    const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(logs.length, 1);
    assert.equal(logs[0].args[0], 'send-message');
    assert.ok(!logs[0].args.includes('--as-user'), 'must never pass --as-user');
    assert.equal(logs[0].args[2], 'main-b');
    assert.ok(logs[0].args[3].includes('<peer_message'));
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('concurrent hook vs Sidecar race delivers every msg_id AT MOST ONCE', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-race-'));
  const { db, paths } = openDb(tmp);
  const workerScript = path.join(tmp, 'race-worker.mjs');

  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'sender', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'receiver', runState: 'idle' });

    const N = 25;
    const t0 = Date.now() - 10_000; // older than 3s grace window
    const msgIds = [];
    for (let i = 0; i < N; i++) {
      // Spread across multiple threads/times so rate limit doesn't block: insert directly or bypass limit by spacing timestamps
      const sent = sendMessage(db, paths, {
        fromPeerId: a.peer_id,
        to: '@receiver',
        message: `Race msg #${i}`,
        now: t0 - (N - i) * 60_000,
      });
      assert.equal(sent.ok, true);
      msgIds.push(sent.msg_id);
    }

    // Spawn 2 parallel child processes: one acting as hook claiming messages, one acting as daemon delivering messages!
    const deliveryMod = path.resolve(__dirname, '../lib/delivery.mjs');
    const dbMod = path.resolve(__dirname, '../lib/db.mjs');
    fs.writeFileSync(
      workerScript,
      `import { openDb } from ${JSON.stringify(dbMod)};
       import { claimQueuedForHook, deliverOneTick } from ${JSON.stringify(deliveryMod)};
       const mode = process.argv[2];
       const home = process.argv[3];
       const peerId = process.argv[4];
       const { db, paths } = openDb(home);
       const claimed = [];
       if (mode === 'hook') {
         for (let i = 0; i < 15; i++) {
           const rows = claimQueuedForHook(db, paths, peerId, { claimOwner: 'race-hook' });
           for (const r of rows) claimed.push(r.msg.msg_id);
           await new Promise(r => setTimeout(r, 2));
         }
       } else {
         const adapters = {
           getConversation: async () => ({ ok: true, found: true, runState: 'idle' }),
           deliverAgentApi: async () => ({ ok: true, mode: 'delivered_agentapi' }),
         };
         for (let i = 0; i < 15; i++) {
           const tick = await deliverOneTick(db, paths, { claimOwner: 'race-daemon', adapters });
           for (const d of tick.delivered) claimed.push(d.msg_id);
           await new Promise(r => setTimeout(r, 2));
         }
       }
       db.close();
       process.stdout.write(JSON.stringify(claimed));`,
    );

    const runWorker = (mode) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, mode, tmp, b.peer_id], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (c) => (out += c));
        child.stderr.on('data', (c) => (err += c));
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`worker ${mode} exited ${code}: ${err}`));
          else resolve(JSON.parse(out));
        });
      });

    const [hookIds, daemonIds] = await Promise.all([runWorker('hook'), runWorker('daemon')]);
    const combined = [...hookIds, ...daemonIds];
    const unique = new Set(combined);

    // Zero duplicates and every single message delivered exactly once!
    assert.equal(combined.length, unique.size, 'duplicate delivery detected between hook and daemon!');
    assert.equal(unique.size, N, `expected all ${N} messages delivered exactly once`);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Parent Relay fallback activates when direct subagent agentapi fails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-relay-'));
  const logPath = path.join(tmp, 'agentapi.jsonl');
  const { db, paths } = openDb(tmp);

  try {
    const sender = registerOrTouchPeer(db, { nativeId: 'main-1', runtime: 'agy-app', alias: 'main-a', runState: 'idle' });
    const parent = registerOrTouchPeer(db, { nativeId: 'main-2', runtime: 'agy-app', alias: 'main-b', runState: 'idle' });
    const child = registerOrTouchPeer(db, {
      nativeId: 'sub-2a',
      runtime: 'agy-app',
      agentType: 'subagent',
      parentPeerId: parent.peer_id,
      rootPeerId: parent.peer_id,
      alias: 'worker-b1',
      runState: 'idle',
    });

    const sent = sendMessage(db, paths, {
      fromPeerId: sender.peer_id,
      to: '@worker-b1',
      message: 'Please run check',
    });
    assert.equal(sent.ok, true);

    const adapters = {
      getConversation: async () => ({ ok: true, found: true, runState: 'idle' }),
      deliverAgentApi: (opts) =>
        deliverAgentApi({
          ...opts,
          agentapiBin: FAKE_AGENTAPI,
          verifyExists: false,
          env: {
            ...process.env,
            FAKE_AGENTAPI_LOG: logPath,
            FAKE_AGENTAPI_FAIL_ID: 'sub-2a',
            FAKE_AGENTAPI_FAIL_MODE: 'transient',
          },
        }),
    };

    const tick = await deliverOneTick(db, paths, { adapters });
    assert.equal(tick.delivered.length, 1);
    assert.equal(tick.delivered[0].delivery_state, 'delivered_relay');

    const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(logs.length, 2); // first attempted sub-2a (failed), second relayed to main-2
    assert.equal(logs[1].args[2], 'main-2');
    assert.ok(logs[1].args[3].includes('<peer_relay'));
    assert.ok(logs[1].args[3].includes('sub-2a'));
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('backoff retries, dead-lettering after 3 attempts, failure fyi receipt, and lease sweeper', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-dlq-'));
  const { db, paths } = openDb(tmp);

  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alice', runState: 'idle' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'bob', runState: 'idle' });
    const t0 = 1_700_000_000_000;

    const sent = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@bob', message: 'Hello', now: t0 });
    assert.equal(sent.ok, true);

    const failingAdapters = {
      getConversation: async () => ({ ok: true, found: true, runState: 'idle' }),
      deliverAgentApi: async () => ({ ok: false, permanent: false, error: 'transient_err' }),
    };

    // Attempt 1 -> queued with 2s backoff
    const r1 = await deliverOneTick(db, paths, { now: t0 + 100, adapters: failingAdapters });
    assert.equal(r1.failed[0].state, 'retry_queued');

    // Attempt 2 -> queued with 8s backoff
    const r2 = await deliverOneTick(db, paths, { now: t0 + 5_000, adapters: failingAdapters });
    assert.equal(r2.failed[0].state, 'retry_queued');

    // Attempt 3 -> dead_letter + passive fyi receipt back to alice
    const r3 = await deliverOneTick(db, paths, { now: t0 + 20_000, adapters: failingAdapters });
    assert.equal(r3.failed[0].state, 'dead_letter');

    const aliceInbox = readInbox(db, { peerId: a.peer_id, unreadOnly: true });
    assert.equal(aliceInbox.count, 1);
    assert.equal(aliceInbox.messages[0].kind, 'fyi');
    assert.equal(aliceInbox.messages[0].wake_policy, 'passive');
    assert.ok(aliceInbox.messages[0].body.includes('delivery failure'));

    // Lease sweeper reclaims crashed claiming row
    const sent2 = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@bob', message: 'Stuck lease', now: t0 + 30_000 });
    db.prepare(
      "UPDATE messages SET delivery_state = 'claiming', claim_owner = 'dead-pid', claim_expires_at = ?, attempts = 1 WHERE msg_id = ?",
    ).run(t0 + 35_000, sent2.msg_id);
    const swept = sweepExpiredLeases(db, paths, t0 + 40_000);
    assert.deepEqual(swept.requeued, [sent2.msg_id]);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy-cli adapter passes -p immediately before prompt, strips ANTIGRAVITY_* env, and ConversationService HTTP checks existence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-cli-adapt-'));
  const agyLog = path.join(tmp, 'agy.jsonl');

  // Spin up local fake ConversationService HTTP server
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.equal(req.headers['x-antigravity-csrf-token'], 'test-csrf');
      const parsed = JSON.parse(body);
      if (parsed.conversationId === 'missing-id') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
        return;
      }
      if (parsed.conversationId === 'btw-live-id') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'not_found',
            message:
              'not_found: conversation btw-live-id not found: trajectory btw-live-id has type CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION: trajectory is not a conversation',
          }),
        );
        return;
      }
      if (parsed.conversationId === 'archived-id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: parsed.conversationId,
            annotations: { title: 'Archived Chat', archived: true },
            state: { runState: 'RUN_STATE_IDLE' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: parsed.conversationId,
          annotations: { title: 'Synced Conversation Title' },
          state: { runState: 'RUN_STATE_IDLE' },
        }),
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // ConversationService check rejects missing ID before agentapi runs
    const missing = await deliverAgentApi({
      nativeId: 'missing-id',
      envelope: 'hi',
      agentapiBin: FAKE_AGENTAPI,
      lsAddress: `127.0.0.1:${port}`,
      csrfToken: 'test-csrf',
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.permanent, true);
    assert.equal(missing.error, 'conversation_not_found_on_app_ls');

    const found = await getConversation('real-id', {
      lsAddress: `127.0.0.1:${port}`,
      csrfToken: 'test-csrf',
    });
    assert.equal(found.ok, true);
    assert.equal(found.found, true);
    assert.equal(found.runState, 'idle');

    // /btw Side Question returns HTTP 404 with CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION:
    // MUST be treated as found=true, isSideQuestion=true (NEVER dead!)
    const btwConv = await getConversation('btw-live-id', {
      lsAddress: `127.0.0.1:${port}`,
      csrfToken: 'test-csrf',
    });
    assert.equal(btwConv.ok, true);
    assert.equal(btwConv.found, true);
    assert.equal(btwConv.isSideQuestion, true);

    const btwDeliver = await deliverAgentApi({
      nativeId: 'btw-live-id',
      envelope: 'hi btw',
      agentapiBin: FAKE_AGENTAPI,
      lsAddress: `127.0.0.1:${port}`,
      csrfToken: 'test-csrf',
    });
    assert.equal(btwDeliver.ok, true);
    assert.equal(btwDeliver.mode, 'delivered_agentapi');

    // reconcilePeers must upgrade /btw to agent_type='side_question' and NEVER mark it dead
    const { db } = openDb(tmp);
    try {
      const p = registerOrTouchPeer(db, {
        nativeId: 'btw-live-id',
        runtime: 'agy-app',
        agentType: 'main',
        alias: 'btw-reconcile',
        runState: 'idle',
      });
      const pMain = registerOrTouchPeer(db, {
        nativeId: 'real-id',
        runtime: 'agy-app',
        agentType: 'main',
        alias: 'main-reconcile',
        runState: 'running',
      });
      const pArch = registerOrTouchPeer(db, {
        nativeId: 'archived-id',
        runtime: 'agy-app',
        agentType: 'main',
        alias: 'arch-reconcile',
        runState: 'idle',
      });
      await reconcilePeers(db, {
        adapters: {
          getConversation: (id) =>
            getConversation(id, { lsAddress: `127.0.0.1:${port}`, csrfToken: 'test-csrf' }),
        },
      });
      const updated = getPeer(db, p.peer_id);
      assert.equal(updated.agent_type, 'side_question');
      assert.equal(updated.run_state, 'idle');
      const updatedMain = getPeer(db, pMain.peer_id);
      assert.equal(updatedMain.run_state, 'idle');
      assert.equal(updatedMain.title, 'Synced Conversation Title');
      const updatedArch = getPeer(db, pArch.peer_id);
      assert.equal(updatedArch.run_state, 'dead');
    } finally {
      db.close();
    }

    // CLI resume strips ANTIGRAVITY_* env and puts -p right before envelope
    const cliRes = await deliverCliResume({
      nativeId: 'cli-conv-1',
      envelope: '<peer_message>hello</peer_message>',
      cwd: tmp,
      agyBin: FAKE_AGY,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: 'localhost:9999',
        ANTIGRAVITY_CSRF_TOKEN: 'secret',
        FAKE_AGY_LOG: agyLog,
      },
    });
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.mode, 'delivered_cli');

    const log = JSON.parse(fs.readFileSync(agyLog, 'utf8').trim());
    assert.deepEqual(log.leakedAgyEnv, []);
    assert.equal(log.args[log.args.length - 2], '-p');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pause kill switch stops daemon and hook claims; claude hook_only stays queued', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-pause-deliv-'));
  const { db, paths } = openDb(tmp);
  try {
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'main-a', runState: 'idle' });
    const cc = registerOrTouchPeer(db, { nativeId: 'cc-1', runtime: 'claude', alias: 'claude-a', runState: 'idle' });

    const sent = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@claude-a', message: 'Hi Claude' });
    assert.equal(sent.ok, true);
    assert.equal(sent.delivery_plan, 'queued_until_active');

    // Daemon leaves claude hook_only message queued instead of dead-lettering
    const tick = await deliverOneTick(db, paths, {
      adapters: { notifyClaudePending: () => ({ ok: true, notified: false }) },
    });
    assert.equal(tick.deferred[0].reason, 'hook_only');
    assert.equal(tick.failed.length, 0);

    // Pause blocks hook claims too
    pauseBus(db, paths, 'stop');
    const claimed = claimQueuedForHook(db, paths, cc.peer_id);
    assert.equal(claimed.length, 0);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('claude_channel atomic claim, Sidecar deferral, Stop catch-up, and dead-PID binding reap', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-chan-deliv-'));
  const { db, paths } = openDb(tmp);
  try {
    const t0 = 1_700_000_000_000;
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'main-a', runState: 'idle', now: t0 });
    const cc = registerOrTouchPeer(db, {
      nativeId: 'cc-chan',
      runtime: 'claude',
      alias: 'claude-chan',
      runState: 'idle',
      now: t0,
    });
    setPeerWakeCapability(db, cc.peer_id, 'claude_channel', { now: t0 });
    upsertChannelBinding(db, { hostPid: 999991, peerId: cc.peer_id, cwd: '/tmp/proj', now: t0 });

    const req = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@claude-chan', message: 'Wake via channel!', now: t0 });
    assert.equal(req.ok, true);
    assert.equal(req.delivery_plan, 'claude_channel_push');

    const fyi = sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@claude-chan', message: 'Passive note', kind: 'fyi', now: t0 + 10 });
    assert.equal(fyi.ok, true);
    assert.equal(fyi.delivery_plan, 'passive_inbox');

    // Sidecar skips claude_channel without dead-lettering or firing macOS notifications
    let notifyCalled = false;
    const tick = await deliverOneTick(db, paths, {
      now: t0 + 50,
      adapters: {
        notifyClaudePending: () => {
          notifyCalled = true;
          return { ok: true, notified: true };
        },
      },
    });
    assert.equal(notifyCalled, false);
    assert.equal(tick.deferred[0].reason, 'claude_channel_owned');
    assert.equal(tick.failed.length, 0);

    // Channel claims only auto-wake messages atomically; hook race gets 0 duplicates
    const claimed = claimQueuedForChannel(db, paths, cc.peer_id, { claimOwner: 'channel:1', now: t0 + 100 });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].msg.msg_id, req.msg_id);
    assert.equal(claimed[0].msg.delivery_state, 'delivered_channel');

    const hookRace = claimQueuedForHook(db, paths, cc.peer_id, { wakePolicies: ['auto'], now: t0 + 101 });
    assert.equal(hookRace.length, 0);

    // Passive fyi remains queued for UserPromptSubmit / read_inbox
    assert.equal(
      db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get(fyi.msg_id).delivery_state,
      'queued',
    );

    // Unanswered delivered_channel request is caught ONCE by Stop catch-up
    const stopCatch = claimUnansweredRequestsForStop(db, paths, cc.peer_id, { now: t0 + 200 });
    assert.equal(stopCatch.length, 1);
    assert.equal(stopCatch[0].msg.msg_id, req.msg_id);
    const stopAgain = claimUnansweredRequestsForStop(db, paths, cc.peer_id, { now: t0 + 300 });
    assert.equal(stopAgain.length, 0);

    // Reconciler reaps dead host_pid binding and reverts wake_capability -> hook_only
    const rec = await reconcilePeers(db, {
      now: t0 + 500,
      adapters: { isPidAlive: () => false },
    });
    assert.ok(rec.updated.some((u) => u.peer_id === cc.peer_id && u.wake_capability === 'hook_only'));
    assert.equal(getPeer(db, cc.peer_id).wake_capability, 'hook_only');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
