import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sendMessage } from '../lib/bus.mjs';
import {
  createClaudeStreamBridge,
  extractResumeSessionId,
  hasStreamJsonFlags,
} from '../lib/claude-stream-bridge.mjs';
import { openDb } from '../lib/db.mjs';
import { getPeer, registerOrTouchPeer } from '../lib/peers.mjs';
import {
  disableVsCodeWake,
  enableVsCodeWake,
  getVsCodeWakeStatus,
  readVsCodeWrapperSetting,
} from '../lib/vscode-wake.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER_BIN = path.resolve(__dirname, '../bin/agy-peers-claude-wrapper');

test('hasStreamJsonFlags and extractResumeSessionId parse VS Code Claude argv accurately', () => {
  assert.equal(
    hasStreamJsonFlags(['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json']),
    true,
  );
  assert.equal(hasStreamJsonFlags(['--output-format=stream-json', '--input-format=stream-json']), true);
  assert.equal(hasStreamJsonFlags(['--version']), false);
  assert.equal(hasStreamJsonFlags(['auth', 'status', '--json']), false);
  assert.equal(hasStreamJsonFlags(['--output-format', 'stream-json']), false);

  assert.equal(extractResumeSessionId(['--resume=abc-123', '--verbose']), 'abc-123');
  assert.equal(extractResumeSessionId(['--resume', 'def-456']), 'def-456');
  assert.equal(extractResumeSessionId(['--verbose']), null);
});

test('createClaudeStreamBridge injects stream-json wake when idle, defers while busy/control-pending, and cleans up', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-vsbridge-'));
  const { db, paths } = openDb(tmp);
  const hostStdin = new PassThrough();
  const hostStdout = new PassThrough();
  const childStdin = new PassThrough();
  const childStdout = new PassThrough();

  const childReceived = [];
  const childRl = readline.createInterface({ input: childStdin });
  childRl.on('line', (l) => childReceived.push(JSON.parse(l)));

  const hostReceived = [];
  const hostRl = readline.createInterface({ input: hostStdout });
  hostRl.on('line', (l) => hostReceived.push(JSON.parse(l)));

  const mainA = registerOrTouchPeer(db, {
    nativeId: 'main-a',
    runtime: 'agy-app',
    alias: 'main-a',
    title: 'Coordinator',
    runState: 'running',
  });
  const cc = registerOrTouchPeer(db, {
    nativeId: 'vs-sess-1',
    runtime: 'claude',
    alias: 'vs-cc-1',
    runState: 'idle',
  });

  const bridge = createClaudeStreamBridge({
    hostStdin,
    hostStdout,
    childStdin,
    childStdout,
    overrideHome: tmp,
    pollMs: 60,
    idleDebounceMs: 10,
  });

  try {
    // 1. Host sends initialize, child responds with session_id + idle state
    hostStdin.write(
      JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } }) + '\n',
    );
    childStdout.write(
      JSON.stringify({ type: 'system', subtype: 'hook_started', session_id: 'vs-sess-1' }) + '\n',
    );
    childStdout.write(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'init-1',
          response: { session_state: 'idle', work_in_flight: { busy: false } },
        },
      }) + '\n',
    );

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(getPeer(db, cc.peer_id).wake_capability, 'claude_channel');
    assert.equal(hostReceived.length, 2);

    // 2. Incoming request while IDLE wakes immediately via stream-json stdin user message
    const req1 = sendMessage(db, paths, {
      fromPeerId: mainA.peer_id,
      to: '@vs-cc-1',
      message: 'Wake up VS Code tab!',
    });
    assert.equal(req1.ok, true);
    assert.equal(req1.delivery_plan, 'claude_channel_push');

    await new Promise((r) => setTimeout(r, 150));
    const injected1 = childReceived.find(
      (m) => m.type === 'user' && m.message?.content?.includes('Wake up VS Code tab!'),
    );
    assert.ok(injected1, 'expected wake prompt injected onto child stdin');
    assert.equal(injected1.session_id, 'vs-sess-1');
    assert.equal(
      db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get(req1.msg_id).delivery_state,
      'delivered_channel',
    );

    // 3. While BUSY (before `result`), second request MUST NOT be injected mid-turn
    const req2 = sendMessage(db, paths, {
      fromPeerId: mainA.peer_id,
      to: '@vs-cc-1',
      message: 'Second message waits until turn ends',
    });
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(
      db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get(req2.msg_id).delivery_state,
      'queued',
    );

    // Passive FYI also stays queued even after idle
    const fyi = sendMessage(db, paths, {
      fromPeerId: mainA.peer_id,
      to: '@vs-cc-1',
      message: 'Passive note',
      kind: 'fyi',
    });

    // 4. Child finishes turn (`result`), bridge becomes idle and injects req2!
    childStdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'vs-sess-1' }) + '\n');
    await new Promise((r) => setTimeout(r, 160));
    const injected2 = childReceived.find(
      (m) => m.type === 'user' && m.message?.content?.includes('Second message waits until turn ends'),
    );
    assert.ok(injected2, 'expected second request injected after result');
    assert.equal(
      db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get(fyi.msg_id).delivery_state,
      'queued',
    );
  } finally {
    bridge.cleanup();
    childRl.close();
    hostRl.close();
    assert.equal(getPeer(db, cc.peer_id).wake_capability, 'hook_only');
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy-peers-claude-wrapper chains to next wrapper transparently and wakes stream-json sessions E2E', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-vswrap-'));
  const { db, paths } = openDb(tmp);

  // Create a fake chained wrapper (simulating a pre-existing custom launcher) that drops argv[1] and runs fake-claude
  const fakeClaude = path.join(tmp, 'fake-claude.mjs');
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.1.999 (Fake Claude)\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'hook_started', session_id: 'e2e-vs-1' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const obj = JSON.parse(line);
  if (obj.type === 'control_request' && obj.request?.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: obj.request_id, response: { session_state: 'idle', work_in_flight: { busy: false } } }
    }) + '\\n');
  } else if (obj.type === 'user') {
    process.stdout.write(JSON.stringify({ type: 'user', message: obj.message, session_id: 'e2e-vs-1', isReplay: true }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'WOKEN_OK' }] }, session_id: 'e2e-vs-1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'e2e-vs-1' }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const fakeNextWrapper = path.join(tmp, 'fake-next-wrapper.sh');
  fs.writeFileSync(
    fakeNextWrapper,
    `#!/usr/bin/env bash
shift # drop bundled claude path just like real wrappers do
exec "${process.execPath}" "${fakeClaude}" "$@"
`,
    { mode: 0o755 },
  );

  // Write claude-wrapper.next pointer
  fs.writeFileSync(path.join(tmp, 'claude-wrapper.next'), `${fakeNextWrapper}\n`, { mode: 0o600 });

  const sender = registerOrTouchPeer(db, { nativeId: 'm1', runtime: 'agy-app', alias: 'sender-a', runState: 'running' });
  registerOrTouchPeer(db, { nativeId: 'e2e-vs-1', runtime: 'claude', alias: 'e2e-vs', runState: 'idle' });

  try {
    // 1. Fast non-stream-json call (--version) passes straight through chained next wrapper
    const ver = execFileSync(WRAPPER_BIN, ['/fake/bundled/claude', '--version'], {
      env: { ...process.env, AGY_PEERS_HOME: tmp },
      encoding: 'utf8',
    }).trim();
    assert.equal(ver, '2.1.999 (Fake Claude)');

    // 2. Live bidirectional stream-json session wakes via wrapper!
    const proc = spawn(
      WRAPPER_BIN,
      [
        '/fake/bundled/claude',
        '--output-format',
        'stream-json',
        '--verbose',
        '--input-format',
        'stream-json',
        '--replay-user-messages',
      ],
      {
        env: { ...process.env, AGY_PEERS_HOME: tmp },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const outLines = [];
    const rl = readline.createInterface({ input: proc.stdout });
    const waitFor = (pred, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const hit = outLines.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error('timeout waiting for stream-json output')), timeoutMs);
        const onLine = (line) => {
          const obj = JSON.parse(line);
          outLines.push(obj);
          if (pred(obj)) {
            clearTimeout(timer);
            rl.off('line', onLine);
            resolve(obj);
          }
        };
        rl.on('line', onLine);
      });

    proc.stdin.write(
      JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'initialize' } }) + '\n',
    );
    await waitFor((o) => o.type === 'control_response');

    // Send peer message while VS Code tab is idle
    const sent = sendMessage(db, paths, {
      fromPeerId: sender.peer_id,
      to: '@e2e-vs',
      message: 'Live VS Code wake test',
    });
    assert.equal(sent.ok, true);

    const woken = await waitFor(
      (o) => o.type === 'assistant' && o.message?.content?.[0]?.text === 'WOKEN_OK',
      5000,
    );
    assert.ok(woken);
    assert.ok(
      outLines.some((o) => o.type === 'user' && o.isReplay && o.message?.content?.includes('Live VS Code wake test')),
    );

    rl.close();
    proc.stdin.end();
    proc.kill();
    await new Promise((r) => proc.once('exit', r));
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('enableVsCodeWake / disableVsCodeWake preserve JSONC comments and chain/restore existing wrapper', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-vscfg-'));
  const settingsPath = path.join(tmp, 'settings.json');
  const symlinkPath = path.join(tmp, 'bin', 'agy-peers-claude-wrapper');
  const originalSettings = `{
  // Keep this user comment intact
  "editor.fontSize": 14,
  "claudeCode.claudeProcessWrapper": "/opt/custom/existing-wrapper",
  "claudeCode.preferredLocation": "panel"
}
`;
  fs.writeFileSync(settingsPath, originalSettings, 'utf8');

  try {
    const enabled = enableVsCodeWake({ settingsPath, symlinkPath, overrideHome: tmp });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.chained_next_wrapper, '/opt/custom/existing-wrapper');

    const afterEnable = fs.readFileSync(settingsPath, 'utf8');
    assert.ok(afterEnable.includes('// Keep this user comment intact'));
    assert.equal(readVsCodeWrapperSetting(afterEnable), symlinkPath);

    // Idempotent re-enable preserves the original chained_next_wrapper
    const reEnabled = enableVsCodeWake({ settingsPath, symlinkPath, overrideHome: tmp });
    assert.equal(reEnabled.chained_next_wrapper, '/opt/custom/existing-wrapper');

    const status = getVsCodeWakeStatus({ settingsPath, symlinkPath, overrideHome: tmp });
    assert.equal(status.enabled, true);
    assert.equal(status.wrapper_symlink_ok, true);
    assert.equal(status.chained_next_wrapper, '/opt/custom/existing-wrapper');

    // Disable restores original wrapper cleanly
    const disabled = disableVsCodeWake({ settingsPath, symlinkPath, overrideHome: tmp });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.restored_wrapper, '/opt/custom/existing-wrapper');
    const afterDisable = fs.readFileSync(settingsPath, 'utf8');
    assert.ok(afterDisable.includes('// Keep this user comment intact'));
    assert.equal(readVsCodeWrapperSetting(afterDisable), '/opt/custom/existing-wrapper');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
