#!/usr/bin/env node
import { spawn } from 'node:child_process';
import process from 'node:process';
import {
  createClaudeStreamBridge,
  extractResumeSessionId,
  hasStreamJsonFlags,
} from '../lib/claude-stream-bridge.mjs';

function parseBridgeArgv(argv) {
  let nextCmd = null;
  let sepIdx = -1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') {
      sepIdx = i;
      break;
    }
    if (argv[i] === '--next' && argv[i + 1]) {
      nextCmd = argv[i + 1];
      i++;
    }
  }
  const forwarded = sepIdx >= 0 ? argv.slice(sepIdx + 1) : argv;
  return { nextCmd, forwarded };
}

const { nextCmd, forwarded } = parseBridgeArgv(process.argv.slice(2));
const cmd = nextCmd || forwarded[0];
const args = nextCmd ? forwarded : forwarded.slice(1);

if (!cmd) {
  process.stderr.write('[agy-peers-claude-bridge] missing target claude command\n');
  process.exit(127);
}

// Fail-safe: if somehow invoked without bidirectional stream-json flags, inherit stdio directly.
if (!hasStreamJsonFlags(args)) {
  const child = spawn(cmd, args, { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
  child.on('error', (err) => {
    process.stderr.write(`[agy-peers-claude-bridge] spawn error: ${err?.message || err}\n`);
    process.exit(127);
  });
} else {
  const child = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  const bridge = createClaudeStreamBridge({
    hostStdin: process.stdin,
    hostStdout: process.stdout,
    childStdin: child.stdin,
    childStdout: child.stdout,
    childPid: child.pid,
    initialSessionId: extractResumeSessionId(args),
    cwd: process.cwd(),
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGHUP', () => forwardSignal('SIGHUP'));

  child.on('error', (err) => {
    bridge.cleanup();
    process.stderr.write(`[agy-peers-claude-bridge] spawn error: ${err?.message || err}\n`);
    process.exit(127);
  });

  child.on('exit', (code, signal) => {
    bridge.cleanup();
    if (signal) {
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(128);
      }
      return;
    }
    process.exit(code ?? 0);
  });
}
