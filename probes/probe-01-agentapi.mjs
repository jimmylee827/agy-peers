#!/usr/bin/env node
/**
 * Probe 0.1 & 0.5:
 * - agentapi get-conversation-metadata
 * - ConversationService/GetConversation, CreateConversation, DeleteConversation
 * - agentapi send-message (agent-message mode, NO --as-user) to:
 *   (a) Idle Antigravity App Main conversation
 *   (b) Running Antigravity App Main conversation
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGENTAPI = path.join(os.homedir(), '.gemini/antigravity/bin/agentapi');
const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
const SELF_ID = process.env.ANTIGRAVITY_CONVERSATION_ID;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;

if (!LS_ADDR || !CSRF || !SELF_ID) {
  console.error('Missing ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN / ANTIGRAVITY_CONVERSATION_ID');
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

const results = { timestamp: new Date().toISOString(), selfId: SELF_ID };
const createdIds = [];

try {
  // 1. Self metadata via agentapi & ConversationService
  results.selfAgentApiMeta = runAgentApi(['get-conversation-metadata', SELF_ID]);
  results.selfGetConversation = await cs('GetConversation', { conversationId: SELF_ID });

  // 2. Probe 0.1a: Idle Antigravity App Main conversation
  const createA = await cs('CreateConversation', {
    projectId: PROJECT_ID,
    title: '[agy-peers probe 0.1a] idle main',
    model: 'flash_lite',
    tags: ['agy-peers-probe'],
  });
  results.probe01a_create = createA;
  const idA = createA.json?.conversation?.id;
  if (idA) {
    createdIds.push(idA);
    results.probe01a_initialGet = await cs('GetConversation', { conversationId: idA });
    results.probe01a_agentApiMeta = runAgentApi(['get-conversation-metadata', idA]);

    // Send agent message (NO --as-user)
    results.probe01a_send = runAgentApi([
      'send-message',
      '--title=[agy-peers probe] From main',
      idA,
      'This is an automated probe. Reply with exactly: PROBE_01A_OK',
    ]);
    // Poll to see if it wakes (goes RUNNING -> IDLE or updates transcript)
    const afterStart = await waitForState(idA, ['RUN_STATE_RUNNING'], 8_000);
    results.probe01a_wakeCheck = afterStart;
    const afterIdle = await waitForState(idA, ['RUN_STATE_IDLE'], 45_000);
    results.probe01a_idleCheck = afterIdle;

    // Read transcript if present
    const tPath = path.join(
      process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(process.env.HOME, '.gemini/antigravity'),
      'brain',
      idA,
      '.system_generated/logs/transcript.jsonl',
    );
    if (fs.existsSync(tPath)) {
      results.probe01a_transcriptPath = tPath;
      results.probe01a_transcriptLines = fs.readFileSync(tPath, 'utf8').trim().split('\n').slice(0, 10);
    } else {
      results.probe01a_transcriptPath = null;
    }

    // 3. Probe 0.1b: Running Antigravity App Main conversation
    // Kick off a turn that takes ~4 seconds (sleep 4 via run_command), then while RUNNING send another agentapi send-message
    results.probe01b_kickoff = runAgentApi([
      'send-message',
      '--title=[agy-peers probe] Kickoff',
      idA,
      'Run the shell command `sleep 4 && echo KICKOFF_DONE` using run_command, then reply KICKOFF_OK.',
    ]);
    const runningState = await waitForState(idA, ['RUN_STATE_RUNNING'], 10_000);
    results.probe01b_runningState = runningState;
    if (runningState.matched === 'RUN_STATE_RUNNING') {
      results.probe01b_sendWhileRunning = runAgentApi([
        'send-message',
        '--title=[agy-peers probe] Mid-run',
        idA,
        'Second message sent while running. Reply MIDRUN_OK when you see this.',
      ]);
      // Wait for completion
      await new Promise((r) => setTimeout(r, 2000));
      results.probe01b_afterIdle = await waitForState(idA, ['RUN_STATE_IDLE'], 45_000);
      if (fs.existsSync(tPath)) {
        results.probe01b_transcriptTail = fs.readFileSync(tPath, 'utf8').trim().split('\n').slice(-10);
      }
    }
  }
} finally {
  results.cleanup = [];
  for (const id of createdIds) {
    const del = await cs('DeleteConversation', { conversationId: id });
    results.cleanup.push({ id, ok: del.ok, status: del.status });
  }
}

console.log(JSON.stringify(results, null, 2));
