#!/usr/bin/env node
/**
 * Probe 0.1c & 0.2 (Sub-agent same-tree + cross-tree):
 * 1. Inspect same-tree subagent metadata + transcript header
 * 2. Call agentapi send-message directly on idle same-tree subagent
 * 3. Create disposable Main B -> ask it to spawn a flash_lite subagent B1 ->
 *    call agentapi send-message directly on B1 from THIS conversation (cross-tree!)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGENTAPI = path.join(os.homedir(), '.gemini/antigravity/bin/agentapi');
const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;
const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(process.env.HOME, '.gemini/antigravity');
const SAME_TREE_SUBAGENT_ID = process.argv[2];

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

function runAgentApi(args) {
  try {
    const stdout = execFileSync(AGENTAPI, args, {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      exitCode: err.status ?? -1,
      stdout: err.stdout?.toString?.('utf8') ?? '',
      stderr: err.stderr?.toString?.('utf8') ?? err.message,
    };
  }
}

async function waitForState(convId, targetStates, timeoutMs = 45_000) {
  const start = Date.now();
  const seen = [];
  while (Date.now() - start < timeoutMs) {
    const r = await cs('GetConversation', { conversationId: convId });
    const st = r.json?.state?.runState;
    if (seen[seen.length - 1] !== st) seen.push(st);
    if (targetStates.includes(st)) {
      return { matched: st, seen, conv: r.json, elapsedMs: Date.now() - start };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  const final = await cs('GetConversation', { conversationId: convId });
  return { matched: null, seen, conv: final.json, elapsedMs: Date.now() - start };
}

function readTranscript(id) {
  const p = path.join(APP_DATA, 'brain', id, '.system_generated/logs/transcript.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => {
    try { return JSON.parse(l); } catch { return l; }
  });
}

const results = { timestamp: new Date().toISOString(), sameTreeId: SAME_TREE_SUBAGENT_ID };
const toDelete = [];

try {
  // Part 1: Same-tree subagent
  if (SAME_TREE_SUBAGENT_ID) {
    results.sameTree_get = await cs('GetConversation', { conversationId: SAME_TREE_SUBAGENT_ID });
    results.sameTree_meta = runAgentApi(['get-conversation-metadata', SAME_TREE_SUBAGENT_ID]);
    const tBefore = readTranscript(SAME_TREE_SUBAGENT_ID);
    results.sameTree_transcriptBefore = tBefore;

    results.sameTree_send = runAgentApi([
      'send-message',
      '--title=[agy-peers probe] SameTree',
      SAME_TREE_SUBAGENT_ID,
      'This is a same-tree agentapi probe. Reply with exactly: SAME_TREE_WAKE_OK',
    ]);
    results.sameTree_wakeRun = await waitForState(SAME_TREE_SUBAGENT_ID, ['RUN_STATE_RUNNING'], 8_000);
    results.sameTree_wakeIdle = await waitForState(SAME_TREE_SUBAGENT_ID, ['RUN_STATE_IDLE'], 45_000);
    await new Promise((r) => setTimeout(r, 800));
    results.sameTree_transcriptAfterNew = readTranscript(SAME_TREE_SUBAGENT_ID).slice(tBefore.length);
  }

  // Part 2: Cross-tree subagent (spawned by disposable Main B)
  const createB = await cs('CreateConversation', {
    projectId: PROJECT_ID,
    title: '[agy-peers probe 0.1c] Main B parent',
    model: 'flash_lite',
    tags: ['agy-peers-probe'],
    prompt: [{
      text: 'Call invoke_subagent with TypeName="self", Role="Cross Tree Child", Model="flash_lite", Prompt="Reply with exactly CHILD_INIT_OK and stop." Immediately after calling invoke_subagent, stop calling tools and tell me the child conversationId.',
    }],
  });
  const idB = createB.json?.conversation?.id;
  results.mainB_id = idB;
  if (idB) {
    toDelete.push(idB);
    await new Promise((r) => setTimeout(r, 2000));
    results.mainB_idle1 = await waitForState(idB, ['RUN_STATE_IDLE'], 45_000);
    // Find child via ListConversations(parentConversationId: idB)
    const children = await cs('ListConversations', { parentConversationId: idB, pageSize: 10 });
    results.mainB_children = children;
    const childId = children.json?.conversations?.[0]?.id;
    results.crossTreeChildId = childId || null;

    if (childId) {
      toDelete.push(childId);
      // Wait for child to finish its init turn and go IDLE
      results.crossTree_childInitIdle = await waitForState(childId, ['RUN_STATE_IDLE'], 45_000);
      await new Promise((r) => setTimeout(r, 800));
      results.crossTree_get = await cs('GetConversation', { conversationId: childId });
      results.crossTree_meta = runAgentApi(['get-conversation-metadata', childId]);
      const childTBefore = readTranscript(childId);
      results.crossTree_transcriptBeforeCount = childTBefore.length;

      // Send agentapi send-message directly to cross-tree child!
      results.crossTree_send = runAgentApi([
        'send-message',
        '--title=[agy-peers probe] CrossTree',
        childId,
        'This is a CROSS-TREE agentapi probe from a different root conversation. Reply with exactly: CROSS_TREE_WAKE_OK',
      ]);
      results.crossTree_wakeRun = await waitForState(childId, ['RUN_STATE_RUNNING'], 10_000);
      results.crossTree_wakeIdle = await waitForState(childId, ['RUN_STATE_IDLE'], 45_000);
      await new Promise((r) => setTimeout(r, 800));
      results.crossTree_transcriptAfterNew = readTranscript(childId).slice(childTBefore.length);
    }
  }
} finally {
  results.cleanup = [];
  for (const id of toDelete.reverse()) {
    const del = await cs('DeleteConversation', { conversationId: id });
    results.cleanup.push({ id, ok: del.ok, status: del.status });
  }
}

console.log(JSON.stringify(results, null, 2));
