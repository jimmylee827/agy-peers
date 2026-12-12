#!/usr/bin/env node
/**
 * Phase 4 Live End-to-End Smoke Verification against the REAL installed
 * ~/.agy-peers/bus.db, live running Antigravity Sidecar, real Antigravity hooks & MCP,
 * and real Claude Code hooks!
 *
 * Cleans up all disposable conversations and smoke rows from ~/.agy-peers/bus.db on exit.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../lib/db.mjs';
import { getPeer } from '../lib/peers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = path.resolve(__dirname, '../bin/agy-peers.mjs');

const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;
const CLI = path.join(os.homedir(), '.local/bin/agy-peers');
const CLAUDE_BIN = path.join(os.homedir(), '.local/bin/claude');

if (!LS_ADDR || !CSRF) {
  console.error('Must run inside Antigravity shell with ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN');
  process.exit(1);
}

async function cs(method, body = {}) {
  const res = await fetch(`http://${LS_ADDR}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': CSRF,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, json, raw: text };
}

function cli(args) {
  const out = execFileSync(CLI, [...args, '--json'], { encoding: 'utf8' });
  return JSON.parse(out);
}

async function waitForIdle(convId, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await cs('GetConversation', { conversationId: convId });
    if (r.json?.state?.runState === 'RUN_STATE_IDLE') return r.json;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${convId} to become IDLE`);
}

async function waitForCondition(fn, timeoutMs = 30_000, intervalMs = 350) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

const report = { timestamp: new Date().toISOString(), scenarios: {} };
const createdConvIds = [];
const createdPeerIds = [];
const createdThreadIds = [];

try {
  // === SCENARIO 1: Live Main A <-> Idle Main B via LIVE Sidecar + real Hooks + real MCP ===
  const createB = await cs('CreateConversation', {
    projectId: PROJECT_ID,
    title: '[agy-peers smoke] Main B',
    model: 'flash_lite',
    tags: ['agy-peers-smoke'],
    prompt: [{ text: 'Reply with only: B_READY' }],
  });
  const idB = createB.json?.conversation?.id;
  assert.ok(idB, 'failed to create Main B');
  createdConvIds.push(idB);
  const peerBId = `agy-app:${idB}`;
  createdPeerIds.push(peerBId);
  await new Promise((r) => setTimeout(r, 1500));
  await waitForIdle(idB);

  // Verify Main B auto-registered via real SessionStart/Stop hook!
  const peerB = await waitForCondition(() => {
    const { db } = openDb();
    try { return getPeer(db, peerBId); } finally { db.close(); }
  }, 10_000);
  assert.ok(peerB, 'Main B should be auto-registered by real installed Antigravity hooks');

  // Create Main A and have it message Main B via REAL MCP + PreToolUse overwrite!
  const createA = await cs('CreateConversation', {
    projectId: PROJECT_ID,
    title: '[agy-peers smoke] Main A',
    model: 'flash_lite',
    tags: ['agy-peers-smoke'],
    prompt: [{
      text: `Use call_mcp_tool with ServerName="claude-mcp_agy-peers", ToolName="send_peer", Arguments={"to":"${peerBId}","kind":"request","message":"Compute 6*7 and reply using call_mcp_tool(ServerName=\\"claude-mcp_agy-peers\\", ToolName=\\"reply_peer\\", Arguments={\\"msg_id\\":\\"<msg_id>\\",\\"message\\":\\"42\\"}). Reply ONLY via reply_peer."}. After send_peer returns, tell me the msg_id and stop.`,
    }],
  });
  const idA = createA.json?.conversation?.id;
  assert.ok(idA, 'failed to create Main A');
  createdConvIds.push(idA);
  const peerAId = `agy-app:${idA}`;
  createdPeerIds.push(peerAId);

  // Wait for message A -> B to be created AND delivered by the LIVE Sidecar AND replied by B!
  const exchange = await waitForCondition(() => {
    const { db } = openDb();
    try {
      const msgs = db.prepare(
        `SELECT * FROM messages WHERE (from_peer_id = ? AND to_peer_id = ?) OR (from_peer_id = ? AND to_peer_id = ?) ORDER BY created_at ASC`,
      ).all(peerAId, peerBId, peerBId, peerAId);
      if (msgs.length >= 2) {
        const req = msgs.find((m) => m.from_peer_id === peerAId && m.to_peer_id === peerBId);
        const rep = msgs.find((m) => m.from_peer_id === peerBId && m.to_peer_id === peerAId);
        if (req && rep) return { req, rep };
      }
      return null;
    } finally {
      db.close();
    }
  }, 45_000);

  if (exchange) {
    createdThreadIds.push(exchange.req.thread_id);
  }
  await waitForIdle(idA, 30_000).catch(() => {});
  await waitForIdle(idB, 30_000).catch(() => {});

  // Inspect Main B transcript to prove wake arrived as SYSTEM_MESSAGE (not USER_EXPLICIT)
  const bTranscriptPath = path.join(os.homedir(), '.gemini/antigravity/brain', idB, '.system_generated/logs/transcript.jsonl');
  const bTranscript = fs.existsSync(bTranscriptPath)
    ? fs.readFileSync(bTranscriptPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    : [];
  const wakeStep = bTranscript.find((s) => typeof s.content === 'string' && s.content.includes('<peer_message'));

  report.scenarios.mainToMain = {
    ok: Boolean(exchange && wakeStep && wakeStep.source === 'SYSTEM'),
    peerA: peerAId,
    peerB: peerBId,
    reqState: exchange?.req?.delivery_state,
    repState: exchange?.rep?.delivery_state,
    repBody: exchange?.rep?.body,
    wakeStepSource: wakeStep?.source || null,
    wakeStepType: wakeStep?.type || null,
  };

  // === SCENARIO 2: Cross-tree Sub-agent wake via LIVE Sidecar ===
  // Ask Main B to spawn a flash_lite self subagent B1
  const createBParent = await cs('CreateConversation', {
    projectId: PROJECT_ID,
    title: '[agy-peers smoke] Parent of B1',
    model: 'flash_lite',
    tags: ['agy-peers-smoke'],
    prompt: [{
      text: 'Call invoke_subagent with TypeName="self", Role="Smoke Worker B1", Model="flash_lite", Prompt="Reply WORKER_READY and stop." Then stop.',
    }],
  });
  const idParent = createBParent.json?.conversation?.id;
  assert.ok(idParent);
  createdConvIds.push(idParent);
  createdPeerIds.push(`agy-app:${idParent}`);
  await new Promise((r) => setTimeout(r, 2000));
  await waitForIdle(idParent);

  const children = await cs('ListConversations', { parentConversationId: idParent, pageSize: 5 });
  const idSub = children.json?.conversations?.[0]?.id;
  assert.ok(idSub, 'Parent should have spawned subagent B1');
  createdConvIds.push(idSub);
  const peerSubId = `agy-app:${idSub}`;
  createdPeerIds.push(peerSubId);
  await waitForIdle(idSub);

  const peerSub = await waitForCondition(() => {
    const { db } = openDb();
    try { return getPeer(db, peerSubId); } finally { db.close(); }
  }, 10_000);

  // Send from Main A -> Cross-tree Sub-agent B1 via CLI (same bus, delivered by LIVE Sidecar!)
  const sendToSub = cli(['send', peerSubId, 'Cross-tree smoke ping: reply using reply_peer with SUB_PONG', '--from', peerAId]);
  if (sendToSub.thread_id) createdThreadIds.push(sendToSub.thread_id);

  const subDelivered = await waitForCondition(() => {
    const { db } = openDb();
    try {
      const m = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get(sendToSub.msg_id);
      if (m && m.delivery_state !== 'queued' && m.delivery_state !== 'claiming') return m;
      return null;
    } finally {
      db.close();
    }
  }, 20_000);
  await waitForIdle(idSub, 30_000).catch(() => {});

  report.scenarios.crossTreeSubagent = {
    ok: Boolean(peerSub && peerSub.agent_type === 'subagent' && subDelivered && subDelivered.delivery_state === 'delivered_agentapi'),
    subPeerId: peerSubId,
    subAgentType: peerSub?.agent_type,
    deliveryState: subDelivered?.delivery_state,
  };

  // === SCENARIO 3: Live Kill Switch (pause/resume) + Hop Cap ===
  const paused = cli(['pause', 'smoke-test']);
  assert.equal(paused.paused, true);
  let blockedWhilePaused = null;
  try {
    cli(['send', peerBId, 'Should fail while paused', '--from', peerAId]);
  } catch (err) {
    blockedWhilePaused = JSON.parse(err.stdout.toString('utf8'));
  }
  const resumed = cli(['resume']);
  assert.equal(resumed.paused, false);

  const cap1 = cli(['send', peerBId, 'Hop cap 1/1', '--from', peerAId, '--max-hops', '1', '--kind', 'fyi']);
  createdThreadIds.push(cap1.thread_id);
  const capReq = cli(['send', peerBId, 'Hop 1 of 1', '--from', peerAId, '--thread', cap1.thread_id, '--kind', 'request']);
  let capBlocked = null;
  try {
    cli(['send', peerBId, 'Hop 2 of 1 should fail', '--from', peerAId, '--thread', cap1.thread_id, '--kind', 'request']);
  } catch (err) {
    capBlocked = JSON.parse(err.stdout.toString('utf8'));
  }

  report.scenarios.killSwitchAndHopCap = {
    ok: Boolean(blockedWhilePaused?.error === 'bus_paused' && capReq.thread_status === 'budget_exhausted' && capBlocked?.error === 'hop_budget_exhausted'),
    pauseError: blockedWhilePaused?.error,
    hopCapStatus: capReq.thread_status,
    hopCapError: capBlocked?.error,
  };

  // === SCENARIO 4: Claude Code <-> Antigravity Main via REAL installed ~/.claude/settings.json hooks ===
  const tmpCcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-smoke-cc-'));
  let ccSessionId = null;
  try {
    // Run Claude CLI briefly so its REAL SessionStart + UserPromptSubmit hooks fire against ~/.agy-peers/bus.db
    try {
      const out = execFileSync(CLAUDE_BIN, ['-p', '--output-format', 'json', 'hello'], {
        cwd: tmpCcDir,
        encoding: 'utf8',
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      ccSessionId = JSON.parse(out.trim()).session_id;
    } catch (err) {
      const stdout = err.stdout?.toString?.('utf8') || '';
      try { ccSessionId = JSON.parse(stdout.trim()).session_id; } catch {}
    }

    if (ccSessionId) {
      const ccPeerId = `claude:${ccSessionId}`;
      createdPeerIds.push(ccPeerId);
      const { db } = openDb();
      let ccPeer;
      try { ccPeer = getPeer(db, ccPeerId); } finally { db.close(); }

      // Send message from Antigravity Main A -> real Claude Code peer
      const toCc = cli(['send', ccPeerId, 'Hello real Claude Code session from Antigravity Main!', '--from', peerAId]);
      createdThreadIds.push(toCc.thread_id);

      // Run real installed Claude UserPromptSubmit hook command directly to verify claim + additionalContext
      const hookOut = execFileSync(
        process.execPath,
        [CLI_SCRIPT, 'hook', 'claude', 'user-prompt-submit'],
        {
          input: JSON.stringify({ session_id: ccSessionId, cwd: tmpCcDir, hook_event_name: 'UserPromptSubmit', prompt: 'check' }),
          encoding: 'utf8',
        },
      );
      const parsedHook = JSON.parse(hookOut);

      // Reply from Claude Code peer back to Antigravity Main A -> delivered by LIVE Sidecar!
      const ccRep = cli(['reply', toCc.msg_id, 'Claude Code received and replied!', '--from', ccPeerId]);
      const repDelivered = await waitForCondition(() => {
        const { db: d2 } = openDb();
        try {
          const m = d2.prepare('SELECT * FROM messages WHERE msg_id = ?').get(ccRep.msg_id);
          if (m && m.delivery_state !== 'queued' && m.delivery_state !== 'claiming') return m;
          return null;
        } finally {
          d2.close();
        }
      }, 20_000);

      report.scenarios.claudeInterop = {
        ok: Boolean(
          ccPeer &&
          ccPeer.runtime === 'claude' &&
          parsedHook?.hookSpecificOutput?.additionalContext?.includes('Hello real Claude Code session') &&
          repDelivered &&
          repDelivered.delivery_state === 'delivered_agentapi',
        ),
        ccPeerId,
        hookInjected: Boolean(parsedHook?.hookSpecificOutput?.additionalContext?.includes('Hello real Claude Code session')),
        replyToAgyDeliveryState: repDelivered?.delivery_state,
      };
    }
  } finally {
    fs.rmSync(tmpCcDir, { recursive: true, force: true });
  }
} finally {
  // Clean up disposable conversations in Antigravity App
  report.cleanup = { conversations: [], dbCleaned: false };
  for (const id of createdConvIds.reverse()) {
    const del = await cs('DeleteConversation', { conversationId: id });
    report.cleanup.conversations.push({ id, ok: del.ok });
  }
  // Clean up disposable smoke rows from ~/.agy-peers/bus.db so user starts with a spotless DB
  const { db } = openDb();
  try {
    for (const tid of createdThreadIds) {
      db.prepare('DELETE FROM wake_events WHERE msg_id IN (SELECT msg_id FROM messages WHERE thread_id = ?)').run(tid);
      db.prepare('DELETE FROM messages WHERE thread_id = ?').run(tid);
      db.prepare('DELETE FROM threads WHERE thread_id = ?').run(tid);
    }
    for (const pid of createdPeerIds) {
      db.prepare('DELETE FROM wake_events WHERE to_peer_id = ?').run(pid);
      db.prepare('DELETE FROM messages WHERE from_peer_id = ? OR to_peer_id = ?').run(pid, pid);
      db.prepare('DELETE FROM peers WHERE peer_id = ?').run(pid);
    }
    report.cleanup.dbCleaned = true;
  } finally {
    db.close();
  }
}

console.log(JSON.stringify(report, null, 2));
