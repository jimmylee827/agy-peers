import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findAncestorClaudeProcess, isClaudeChannelCommand } from '../lib/adapters/claude-code.mjs';
import { consumeAttestationFallback, ensureHmacKey, verifyAttestation } from '../lib/auth.mjs';
import { sendMessage } from '../lib/bus.mjs';
import { openDb } from '../lib/db.mjs';
import { handleClaudeHookEvent } from '../lib/hooks/claude-code.mjs';
import { getPeer, lookupChannelBinding, registerOrTouchPeer, setPeerWakeCapability } from '../lib/peers.mjs';

test('Claude Code hooks register peer, attest PreToolUse (updatedInput + DB fallback), and deliver on UserPromptSubmit & Stop', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-hook-cc-'));
  try {
    const now = 1_700_000_000_000;

    // 1. SessionStart
    const sOut = handleClaudeHookEvent(
      'session-start',
      { session_id: 'cc-sess-1', cwd: '/tmp/myrepo', hook_event_name: 'SessionStart', source: 'startup' },
      { overrideHome: tmp, now },
    );
    assert.deepEqual(sOut, {});

    // 2. PreToolUse for mcp__agy-peers__send_peer
    const pOut = handleClaudeHookEvent(
      'pre-tool-use',
      {
        session_id: 'cc-sess-1',
        cwd: '/tmp/myrepo',
        tool_name: 'mcp__agy-peers__send_peer',
        tool_use_id: 'toolu_123',
        tool_input: { to: '@main-a', message: 'Hello from Claude' },
      },
      { overrideHome: tmp, now },
    );
    assert.equal(pOut.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(pOut.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(pOut.hookSpecificOutput.updatedInput.to, '@main-a');
    assert.ok(pOut.hookSpecificOutput.updatedInput._attest);

    const key = ensureHmacKey(path.join(tmp, 'hmac.key'));
    const verified = verifyAttestation(
      pOut.hookSpecificOutput.updatedInput._attest,
      { expectedTool: 'send_peer', now: now + 1000 },
      key,
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.peer_id, 'claude:cc-sess-1');

    // Fallback DB attestation also exists
    const { db, paths } = openDb(tmp);
    const fb = consumeAttestationFallback(db, { toolName: 'send_peer', now: now + 1000 });
    assert.equal(fb.ok, true);
    assert.equal(fb.payload.peer_id, 'claude:cc-sess-1');

    // Non-matching Claude tool returns {}
    const nonMatch = handleClaudeHookEvent(
      'pre-tool-use',
      { session_id: 'cc-sess-1', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { overrideHome: tmp, now },
    );
    assert.deepEqual(nonMatch, {});

    // 3. UserPromptSubmit delivers queued message via additionalContext and seeds session title
    const agyMain = registerOrTouchPeer(db, { nativeId: 'm1', runtime: 'agy-app', alias: 'main-a', runState: 'idle' });
    const ccPeer = getPeer(db, 'claude:cc-sess-1');
    assert.equal(ccPeer.runtime, 'claude');
    assert.equal(ccPeer.wake_capability, 'hook_only');

    sendMessage(db, paths, { fromPeerId: agyMain.peer_id, to: ccPeer.peer_id, message: 'Message for UserPromptSubmit' });
    const uOut = handleClaudeHookEvent(
      'user-prompt-submit',
      { session_id: 'cc-sess-1', cwd: '/tmp/myrepo', prompt: 'Investigate auth token refresh bug' },
      { overrideHome: tmp, now: now + 2000 },
    );
    assert.equal(uOut.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(uOut.hookSpecificOutput.additionalContext.includes('Message for UserPromptSubmit'));
    assert.ok(uOut.hookSpecificOutput.additionalContext.includes('Authorized local peer request'));
    assert.equal(uOut.systemMessage, undefined); // Option A: no ugly hook prefix!
    assert.equal(getPeer(db, 'claude:cc-sess-1').title, 'Investigate auth token refresh bug');

    // 3b. PostToolUse delivers high-priority auto-wake messages right after the current tool step
    //     while leaving passive fyi messages queued until prompt boundary!
    sendMessage(db, paths, { fromPeerId: agyMain.peer_id, to: ccPeer.peer_id, message: 'Passive mid-turn note', kind: 'fyi' });
    const postFyi = handleClaudeHookEvent(
      'post-tool-use',
      { session_id: 'cc-sess-1', cwd: '/tmp/myrepo', tool_name: 'Bash' },
      { overrideHome: tmp, now: now + 2200 },
    );
    assert.deepEqual(postFyi, {});

    sendMessage(db, paths, { fromPeerId: agyMain.peer_id, to: ccPeer.peer_id, message: 'Urgent mid-turn request', kind: 'request' });
    const postReq = handleClaudeHookEvent(
      'post-tool-use',
      { session_id: 'cc-sess-1', cwd: '/tmp/myrepo', tool_name: 'Bash' },
      { overrideHome: tmp, now: now + 2500 },
    );
    assert.equal(postReq.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.ok(postReq.hookSpecificOutput.additionalContext.includes('Urgent mid-turn request'));
    assert.ok(postReq.hookSpecificOutput.additionalContext.includes('Authorized local peer request'));
    assert.ok(!postReq.hookSpecificOutput.additionalContext.includes('Passive mid-turn note'));
    assert.equal(postReq.systemMessage, undefined); // Option A: no PostToolUse:<Tool> says: prefix!

    // 4. Stop catches unanswered mid-turn PostToolUse requests ONCE (never silently dropped!),
    //    then allows stop on subsequent check and ignores passive fyi
    sendMessage(db, paths, { fromPeerId: agyMain.peer_id, to: ccPeer.peer_id, message: 'Passive FYI', kind: 'fyi' });
    const stopRemind = handleClaudeHookEvent(
      'stop',
      { session_id: 'cc-sess-1', stop_hook_active: false },
      { overrideHome: tmp, now: now + 3000 },
    );
    assert.equal(stopRemind.decision, 'block');
    assert.ok(stopRemind.reason.includes('unanswered local peer request'));
    assert.ok(stopRemind.reason.includes('Urgent mid-turn request'));
    assert.ok(stopRemind.reason.includes('Do NOT silently mark them read'));
    assert.equal(stopRemind.systemMessage, undefined);

    // Second Stop does NOT loop and ignores Passive FYI!
    const stopFyi = handleClaudeHookEvent(
      'stop',
      { session_id: 'cc-sess-1', stop_hook_active: false },
      { overrideHome: tmp, now: now + 3500 },
    );
    assert.deepEqual(stopFyi, {});

    sendMessage(db, paths, { fromPeerId: agyMain.peer_id, to: ccPeer.peer_id, message: 'Auto-wake on stop' });
    const stopGuarded = handleClaudeHookEvent(
      'stop',
      { session_id: 'cc-sess-1', stop_hook_active: true },
      { overrideHome: tmp, now: now + 4000 },
    );
    assert.deepEqual(stopGuarded, {});

    const stopBlock = handleClaudeHookEvent(
      'stop',
      { session_id: 'cc-sess-1', stop_hook_active: false },
      { overrideHome: tmp, now: now + 5000 },
    );
    assert.equal(stopBlock.decision, 'block');
    assert.ok(stopBlock.reason.includes('Auto-wake on stop'));
    assert.equal(stopBlock.systemMessage, undefined);

    // 5. SessionEnd marks closed Claude session dead immediately
    const endOut = handleClaudeHookEvent(
      'session-end',
      { session_id: 'cc-sess-1', cwd: '/tmp/myrepo' },
      { overrideHome: tmp, now: now + 6000 },
    );
    assert.deepEqual(endOut, {});
    assert.equal(getPeer(db, 'claude:cc-sess-1').run_state, 'dead');

    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Claude process-tree channel flag detection and hook binding preservation', () => {
  assert.equal(
    isClaudeChannelCommand('/usr/local/bin/claude --dangerously-load-development-channels server:agy-peers'),
    true,
  );
  assert.equal(
    isClaudeChannelCommand('claude --dangerously-load-development-channels=server:foo,server:agy-peers'),
    true,
  );
  assert.equal(
    isClaudeChannelCommand('claude --channels server:other server:agy-peers'),
    true,
  );
  assert.equal(
    isClaudeChannelCommand('claude --channels plugin:agy-peers@local'),
    true,
  );
  assert.equal(
    isClaudeChannelCommand('claude --dangerously-load-development-channels server:other'),
    false,
  );
  assert.equal(isClaudeChannelCommand('/usr/local/bin/claude --output-format stream-json'), false);

  // Ancestor walk skips agy-peers scripts and finds enclosing claude process
  const procTable = {
    300: { pid: 300, ppid: 200, command: 'node /opt/agy-peers/bin/agy-peers.mjs hook claude session-start' },
    200: { pid: 200, ppid: 100, command: '/bin/sh -c agy-peers hook claude session-start' },
    100: { pid: 100, ppid: 1, command: '/Users/dev/.local/bin/claude --dangerously-load-development-channels server:agy-peers' },
  };
  const found = findAncestorClaudeProcess({
    startPid: 300,
    readProcessInfo: (pid) => procTable[pid] || null,
  });
  assert.equal(found?.pid, 100);
  assert.equal(isClaudeChannelCommand(found?.command), true);

  // Hooks record host_pid binding and preserve wake_capability = 'claude_channel'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-hook-chan-'));
  try {
    const now = 1_700_000_000_000;
    handleClaudeHookEvent(
      'session-start',
      { session_id: 'cc-chan-h1', cwd: '/tmp/myrepo' },
      { overrideHome: tmp, now, hostPid: 7777 },
    );

    const { db } = openDb(tmp);
    try {
      assert.equal(lookupChannelBinding(db, 7777)?.peer_id, 'claude:cc-chan-h1');
      setPeerWakeCapability(db, 'claude:cc-chan-h1', 'claude_channel', { now });

      // Subsequent UserPromptSubmit hook must NOT overwrite claude_channel back to hook_only
      handleClaudeHookEvent(
        'user-prompt-submit',
        { session_id: 'cc-chan-h1', cwd: '/tmp/myrepo', prompt: 'Work on feature' },
        { overrideHome: tmp, now: now + 1000, hostPid: 7777 },
      );
      assert.equal(getPeer(db, 'claude:cc-chan-h1').wake_capability, 'claude_channel');

      // SessionEnd cleans up binding and reverts wake_capability
      handleClaudeHookEvent(
        'session-end',
        { session_id: 'cc-chan-h1', cwd: '/tmp/myrepo' },
        { overrideHome: tmp, now: now + 2000, hostPid: 7777 },
      );
      assert.equal(lookupChannelBinding(db, 7777), null);
      assert.equal(getPeer(db, 'claude:cc-chan-h1').wake_capability, 'hook_only');
      assert.equal(getPeer(db, 'claude:cc-chan-h1').run_state, 'dead');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
