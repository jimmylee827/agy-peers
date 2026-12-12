#!/usr/bin/env node
/**
 * Fake `agy` binary for offline CLI wake tests.
 * Verifies `-p` is placed immediately before the prompt and App ANTIGRAVITY_* env vars are stripped.
 */
import fs from 'node:fs';

const logPath = process.env.FAKE_AGY_LOG;
const args = process.argv.slice(2);
const leakedAgyEnv = Object.keys(process.env).filter((k) => k.startsWith('ANTIGRAVITY_'));

if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({ args, leakedAgyEnv, cwd: process.cwd() }) + '\n');
}

const pIdx = args.indexOf('-p');
if (pIdx === -1 || pIdx !== args.length - 2) {
  process.stderr.write('Error: -p must immediately precede the prompt\n');
  process.exit(2);
}

const convIdx = args.indexOf('--conversation');
const convId = convIdx !== -1 ? args[convIdx + 1] : '';
process.stdout.write(
  JSON.stringify({
    conversation_id: convId,
    status: 'SUCCESS',
    response: 'FAKE_CLI_WOKE_OK',
    num_turns: 2,
  }) + '\n',
);
