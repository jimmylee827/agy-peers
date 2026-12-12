import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureHmacKey, verifyAttestation } from '../lib/auth.mjs';
import { sendMessage } from '../lib/bus.mjs';
import { openDb } from '../lib/db.mjs';
import { handleAgyHookEvent } from '../lib/hooks/antigravity.mjs';
import { getPeer, joinBus, registerOrTouchPeer } from '../lib/peers.mjs';

test('Antigravity SessionStart classifies main, subagent, /btw side_question, and agy-cli accurately', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-hook-agy-'));
  try {
    const btwTranscript = path.join(tmp, 'btw.jsonl');
    fs.writeFileSync(btwTranscript, JSON.stringify({ content: '<side_question>Quick question</side_question>' }) + '\n');

    // Main app
    handleAgyHookEvent(
      'session-start',
      {
        conversationId: 'conv-main',
        rootConversationId: 'conv-main',
        cwd: '/tmp/proj',
        transcriptPath: '/Users/x/.gemini/antigravity/brain/conv-main/transcript.jsonl',
      },
      { overrideHome: tmp },
    );

    // Subagent app
    handleAgyHookEvent(
      'session-start',
      {
        conversationId: 'conv-sub',
        rootConversationId: 'conv-main',
        cwd: '/tmp/proj',
        transcriptPath: '/Users/x/.gemini/antigravity/brain/conv-sub/transcript.jsonl',
      },
      { overrideHome: tmp },
    );

    // Side question /btw via legacy marker
    handleAgyHookEvent(
      'session-start',
      {
        conversationId: 'conv-btw',
        rootConversationId: 'conv-main',
        cwd: '/tmp/proj',
        transcriptPath: btwTranscript,
      },
      { overrideHome: tmp },
    );

    // Real Antigravity App /btw: rootConversationId === conversationId, NO <side_question> tag,
    // line 1 has step_index > 0 (forked from parent trajectory)
    const realBtwTranscript = path.join(tmp, 'btw-real.jsonl');
    fs.writeFileSync(
      realBtwTranscript,
      JSON.stringify({ step_index: 199, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n',
    );
    handleAgyHookEvent(
      'pre-invocation',
      {
        conversationId: 'conv-btw-real',
        rootConversationId: 'conv-btw-real',
        cwd: '/tmp/proj',
        transcriptPath: realBtwTranscript,
      },
      { overrideHome: tmp },
    );

    // Real main transcript starting at step_index: 0 MUST stay main (joined: true)
    const realMainTranscript = path.join(tmp, 'main-real.jsonl');
    fs.writeFileSync(
      realMainTranscript,
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n',
    );
    handleAgyHookEvent(
      'pre-invocation',
      {
        conversationId: 'conv-main-real',
        rootConversationId: 'conv-main-real',
        cwd: '/tmp/proj',
        transcriptPath: realMainTranscript,
      },
      { overrideHome: tmp },
    );

    // CLI main
    handleAgyHookEvent(
      'session-start',
      {
        conversationId: 'conv-cli',
        rootConversationId: 'conv-cli',
        cwd: '/tmp/proj',
        transcriptPath: '/Users/x/.gemini/antigravity-cli/brain/conv-cli/transcript_full.jsonl',
      },
      { overrideHome: tmp },
    );

    const { db } = openDb(tmp);
    try {
      const main = getPeer(db, 'agy-app:conv-main');
      const sub = getPeer(db, 'agy-app:conv-sub');
      const btw = getPeer(db, 'agy-app:conv-btw');
      const btwReal = getPeer(db, 'agy-app:conv-btw-real');
      const mainReal = getPeer(db, 'agy-app:conv-main-real');
      const cli = getPeer(db, 'agy-cli:conv-cli');

      assert.equal(main.agent_type, 'main');
      assert.equal(main.joined, true);
      assert.equal(sub.agent_type, 'subagent');
      assert.equal(sub.joined, true);
      assert.equal(btw.agent_type, 'side_question');
      assert.equal(btw.joined, false);
      assert.equal(btwReal.agent_type, 'side_question');
      assert.equal(btwReal.joined, false);
      assert.equal(mainReal.agent_type, 'main');
      assert.equal(mainReal.joined, true);
      assert.equal(cli.runtime, 'agy-cli');
      assert.equal(cli.wake_capability, 'cli_resume');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity PreToolUse injects valid HMAC _attest for BOTH eager and lazy MCP tool calls', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-hook-pretool-'));
  try {
    const now = 1_700_000_000_000;
    // Eager tool
    const eagerOut = handleAgyHookEvent(
      'pre-tool-use',
      {
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        toolCall: {
          id: 'c1',
          name: 'mcp_agy-peers_send_peer',
          args: { to: '@beta', message: 'hi' },
        },
      },
      { overrideHome: tmp, now },
    );
    assert.equal(eagerOut.decision, 'allow');
    assert.ok(eagerOut.overwrite?._attest);

    // Lazy tool via call_mcp_tool
    const lazyOut = handleAgyHookEvent(
      'pre-tool-use',
      {
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        toolCall: {
          id: 'c2',
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agy-peers_agy-peers',
            ToolName: 'bus_join',
            Arguments: { alias: 'my-btw' },
          },
        },
      },
      { overrideHome: tmp, now },
    );
    assert.equal(lazyOut.decision, 'allow');
    assert.equal(lazyOut.overwrite.Arguments.alias, 'my-btw');
    assert.ok(lazyOut.overwrite.Arguments._attest);

    // Non-matching tool passes untouched
    const otherOut = handleAgyHookEvent(
      'pre-tool-use',
      {
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        toolCall: { id: 'c3', name: 'run_command', args: { CommandLine: 'ls' } },
      },
      { overrideHome: tmp, now },
    );
    assert.deepEqual(otherOut, { decision: 'allow' });

    // Verify cryptographic signatures
    const key = ensureHmacKey(path.join(tmp, 'hmac.key'));
    const v1 = verifyAttestation(eagerOut.overwrite._attest, { expectedTool: 'send_peer', now: now + 1000 }, key);
    assert.equal(v1.ok, true);
    assert.equal(v1.payload.peer_id, 'agy-app:conv-1');

    const v2 = verifyAttestation(lazyOut.overwrite.Arguments._attest, { expectedTool: 'bus_join', now: now + 1000 }, key);
    assert.equal(v2.ok, true);
    assert.equal(v2.payload.peer_id, 'agy-app:conv-1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation and Stop hooks inject queued messages once and enforce loop & fyi guards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-hook-flow-'));
  try {
    const { db, paths } = openDb(tmp);
    const a = registerOrTouchPeer(db, { nativeId: 'a', runtime: 'agy-app', alias: 'alpha', runState: 'running' });
    const b = registerOrTouchPeer(db, { nativeId: 'b', runtime: 'agy-app', alias: 'beta', runState: 'running' });

    // Empty PreInvocation returns {} (no static banner noise!)
    const emptyPre = handleAgyHookEvent('pre-invocation', { conversationId: 'b', rootConversationId: 'b' }, { overrideHome: tmp });
    assert.deepEqual(emptyPre, {});

    // Queue a request -> PreInvocation claims and injects it ONCE with inline user_markdown
    sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@beta', message: 'First ping' });
    const pre1 = handleAgyHookEvent('pre-invocation', { conversationId: 'b', rootConversationId: 'b' }, { overrideHome: tmp });
    assert.equal(pre1.injectSteps.length, 1);
    assert.ok(pre1.injectSteps[0].systemMessage.systemMessage.includes('First ping'));
    assert.ok(pre1.injectSteps[0].systemMessage.metadata?.user_markdown?.includes('First ping'));
    assert.ok(pre1.injectSteps[0].systemMessage.metadata?.user_markdown?.includes('@alpha'));

    // Second PreInvocation gets {} (already claimed!)
    const pre2 = handleAgyHookEvent('pre-invocation', { conversationId: 'b', rootConversationId: 'b' }, { overrideHome: tmp });
    assert.deepEqual(pre2, {});

    // Stop catches the unanswered mid-turn request ONCE so deferred requests are never silently dropped
    const stopRemind = handleAgyHookEvent(
      'stop',
      { conversationId: 'b', rootConversationId: 'b', fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' },
      { overrideHome: tmp },
    );
    assert.equal(stopRemind.decision, 'continue');
    assert.ok(stopRemind.reason.includes('unanswered local peer request'));
    assert.ok(stopRemind.reason.includes('First ping'));

    // Next Stop does NOT remind again (max 1 reminder) and ignores passive fyi!
    sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@beta', message: 'FYI only', kind: 'fyi' });
    const stopFyi = handleAgyHookEvent(
      'stop',
      { conversationId: 'b', rootConversationId: 'b', fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' },
      { overrideHome: tmp },
    );
    assert.deepEqual(stopFyi, { decision: 'allow' });

    // Queue auto-wake request -> Stop hook continues ONCE, but respects continuationActive=true!
    sendMessage(db, paths, { fromPeerId: a.peer_id, to: '@beta', message: 'Urgent follow-up' });
    const stopGuarded = handleAgyHookEvent(
      'stop',
      { conversationId: 'b', rootConversationId: 'b', fullyIdle: true, continuationActive: true, terminationReason: 'NO_TOOL_CALL' },
      { overrideHome: tmp },
    );
    assert.deepEqual(stopGuarded, { decision: 'allow' });

    const stopCont = handleAgyHookEvent(
      'stop',
      { conversationId: 'b', rootConversationId: 'b', fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' },
      { overrideHome: tmp },
    );
    assert.equal(stopCont.decision, 'continue');
    assert.ok(stopCont.reason.includes('Urgent follow-up'));

    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
