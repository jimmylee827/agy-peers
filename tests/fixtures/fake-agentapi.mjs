#!/usr/bin/env node
/**
 * Fake agentapi binary for offline tests.
 * Logs invocations to FAKE_AGENTAPI_LOG and supports FAKE_AGENTAPI_FAIL_ID / FAKE_AGENTAPI_FAIL_MODE.
 */
import fs from 'node:fs';

const logPath = process.env.FAKE_AGENTAPI_LOG;
const failId = process.env.FAKE_AGENTAPI_FAIL_ID || '';
const failMode = process.env.FAKE_AGENTAPI_FAIL_MODE || ''; // 'transient' | 'permanent'

const args = process.argv.slice(2);
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({ args, ts: Date.now() }) + '\n');
}

const cmd = args[0];
if (cmd === 'send-message') {
  // Never accept --as-user in tests unless explicitly checking
  if (args.includes('--as-user')) {
    process.stdout.write(JSON.stringify({ response: {}, error: 'UNEXPECTED --as-user FLAG' }) + '\n');
    process.exit(1);
  }
  const positional = args.slice(1).filter((a) => !a.startsWith('--'));
  const recipientId = positional[0];
  const content = positional[1] || '';
  if (failId && recipientId === failId) {
    const errMsg = failMode === 'permanent' ? 'not_found: trajectory not found' : 'temporary rpc timeout';
    process.stdout.write(JSON.stringify({ response: {}, error: errMsg }) + '\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId, content } } }) + '\n');
  process.exit(0);
}

process.stdout.write(JSON.stringify({ response: {} }) + '\n');
