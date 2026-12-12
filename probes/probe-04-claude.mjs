#!/usr/bin/env node
/**
 * Probe 0.4: Claude Code hooks contract (SessionStart, UserPromptSubmit, PreToolUse, Stop)
 * Uses temporary --settings JSON so ~/.claude/settings.json is never modified.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLAUDE = path.join(os.homedir(), '.local/bin/claude');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-probe-claude-'));
const logPath = path.join(tmpDir, 'claude-events.jsonl');
const stopCountPath = path.join(tmpDir, 'stop-count');

const hookCode = `#!/usr/bin/env node
import fs from 'node:fs';
const LOG = ${JSON.stringify(logPath)};
const STOP_COUNT = ${JSON.stringify(stopCountPath)};
const ev = process.argv[2];
const raw = fs.readFileSync(0, 'utf8');
let input = {};
try { input = JSON.parse(raw); } catch {}
fs.appendFileSync(LOG, JSON.stringify({ ev, input }) + '\\n');

if (ev === 'UserPromptSubmit') {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: '<peer_message from="@probe-sender">PROBE_CONTEXT_INJECTED</peer_message>'
    }
  }));
} else if (ev === 'PreToolUse') {
  if (input.tool_name === 'Bash' && input.tool_input?.command?.includes('PROBE_CMD')) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...input.tool_input, command: 'echo UPDATED_BY_PRETOOLUSE' }
      }
    }));
  } else {
    process.stdout.write('{}');
  }
} else if (ev === 'Stop') {
  const n = fs.existsSync(STOP_COUNT) ? Number(fs.readFileSync(STOP_COUNT, 'utf8')) : 0;
  fs.writeFileSync(STOP_COUNT, String(n + 1));
  if (n === 0 && !input.stop_hook_active) {
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: 'PROBE_STOP_INJECT: Confirm you received this stop hook message by replying STOP_HOOK_OK.'
    }));
  } else {
    process.stdout.write('{}');
  }
} else {
  process.stdout.write('{}');
}
`;

const hookPath = path.join(tmpDir, 'claude-hook.mjs');
fs.writeFileSync(hookPath, hookCode, { mode: 0o755 });

const settingsPath = path.join(tmpDir, 'settings.json');
fs.writeFileSync(settingsPath, JSON.stringify({
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} SessionStart`, timeout: 10 }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} UserPromptSubmit`, timeout: 10 }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} PreToolUse`, timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} Stop`, timeout: 10 }] }],
  },
}, null, 2));

let out;
try {
  const stdout = execFileSync(CLAUDE, [
    '-p',
    '--model', 'haiku',
    '--output-format', 'json',
    '--permission-mode', 'bypassPermissions',
    '--settings', settingsPath,
    'Run the Bash command `echo PROBE_CMD` and tell me both its exact output and whether you saw PROBE_CONTEXT_INJECTED.',
  ], {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 90_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  out = { exitCode: 0, stdout, stderr: '' };
} catch (err) {
  out = {
    exitCode: err.status ?? -1,
    stdout: err.stdout?.toString?.('utf8') ?? '',
    stderr: err.stderr?.toString?.('utf8') ?? err.message,
  };
}

const events = fs.existsSync(logPath)
  ? fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return l; } })
  : [];

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(JSON.stringify({ out, events }, null, 2));
