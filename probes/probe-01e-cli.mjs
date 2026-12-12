#!/usr/bin/env node
/**
 * Probe 0.1e: Antigravity CLI (agy) conversation lifecycle & wake adapters.
 * Tests:
 * 1. Create a CLI conversation with `agy -p --model flash_lite --output-format json`
 * 2. Test App `agentapi send-message` and CLI `agentapi send-message` against the CLI conversation ID
 * 3. Test `agy -p --conversation <id> --model flash_lite --output-format json` resume wake
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGY = path.join(os.homedir(), '.gemini/bin/agy');
const APP_AGENTAPI = path.join(os.homedir(), '.gemini/antigravity/bin/agentapi');
const CLI_AGENTAPI = path.join(os.homedir(), '.gemini/antigravity-cli/bin/agentapi');

function run(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-probe-cli-'));
const results = { timestamp: new Date().toISOString(), tmpDir };

try {
  // 1. Create CLI conversation (clean env without ANTIGRAVITY_LS_ADDRESS so agy behaves like standalone CLI)
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('ANTIGRAVITY_')) delete cleanEnv[k];
  }

  const first = run(AGY, ['--model', 'Gemini 4 Hydrogen (Low)', '--output-format', 'json', '-p', 'Reply with exactly: CLI_TURN_1'], {
    cwd: tmpDir,
    env: cleanEnv,
  });
  results.turn1 = first;
  let convId = null;
  try {
    const parsed = JSON.parse(first.stdout.trim());
    results.turn1Parsed = parsed;
    convId = parsed.conversationId || parsed.conversation_id || parsed.session_id || parsed.id;
  } catch {}
  results.convId = convId;

  if (convId) {
    // 2a. Try App agentapi (with current App LS env)
    results.appAgentApiMeta = run(APP_AGENTAPI, ['get-conversation-metadata', convId]);
    results.appAgentApiSend = run(APP_AGENTAPI, ['send-message', convId, 'Reply with CLI_APP_AGENTAPI']);

    // 2b. Try CLI agentapi (without LS env, to see if CLI agentapi can connect when idle)
    results.cliAgentApiNoEnv = run(CLI_AGENTAPI, ['get-conversation-metadata', convId], { env: cleanEnv });

    // 3. Try agy -p --conversation <id> resume
    const second = run(AGY, [
      '--conversation',
      convId,
      '--model',
      'Gemini 4 Hydrogen (Low)',
      '--output-format',
      'json',
      '-p',
      'What exact string did you reply in your previous message? Reply with: PREV=<string> NOW=CLI_TURN_2',
    ], {
      cwd: tmpDir,
      env: cleanEnv,
    });
    results.turn2Resume = second;
    try { results.turn2Parsed = JSON.parse(second.stdout.trim()); } catch {}
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(JSON.stringify(results, null, 2));
