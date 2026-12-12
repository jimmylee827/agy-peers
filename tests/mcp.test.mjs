import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureHmacKey, recordAttestationFallback, signAttestation } from '../lib/auth.mjs';
import { openDb } from '../lib/db.mjs';
import { registerOrTouchPeer } from '../lib/peers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, '../bin/agy-peers-mcp.mjs');

class McpTestClient {
  constructor(homeDir) {
    this.proc = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, AGY_PEERS_HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.pending = new Map();
    this.nextId = 1;
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const cb = this.pending.get(msg.id);
      if (cb) {
        this.pending.delete(msg.id);
        cb(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}`)), 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(res.result, `Expected result from ${name}: ${JSON.stringify(res)}`);
    const parsed = JSON.parse(res.result.content[0].text);
    return { isError: Boolean(res.result.isError), data: parsed };
  }

  close() {
    this.rl.close();
    this.proc.kill();
  }
}

test('MCP stdio server exposes all 10 tools, enforces HMAC attestation, /btw bus_join, and 2-way messaging', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-mcp-'));
  const { db, paths } = openDb(tmp);
  const key = ensureHmacKey(paths.hmacKeyPath);

  const mainA = registerOrTouchPeer(db, {
    nativeId: 'main-a',
    runtime: 'agy-app',
    agentType: 'main',
    alias: 'main-a',
    runState: 'running',
  });
  const btwB = registerOrTouchPeer(db, {
    nativeId: 'btw-b',
    runtime: 'agy-app',
    agentType: 'side_question',
    parentPeerId: mainA.peer_id,
    alias: 'side-b',
    runState: 'running',
  });
  const claudeC = registerOrTouchPeer(db, {
    nativeId: 'cc-1',
    runtime: 'claude',
    agentType: 'main',
    alias: 'claude-c',
    runState: 'running',
  });

  const sign = (peerId, tool, runtime = 'agy-app') =>
    signAttestation({ peerId, tool, runtime }, key);

  const client = new McpTestClient(tmp);
  try {
    // 1. Initialize & tools/list
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'agy-peers');

    const list = await client.request('tools/list');
    assert.equal(list.result.tools.length, 11);

    // 2. Unattested call MUST be rejected
    const unauth = await client.callTool('whoami', {});
    assert.equal(unauth.isError, true);
    assert.equal(unauth.data.error, 'missing_caller_attestation');

    // 3. Forged/wrong-tool token MUST be rejected
    const wrongTool = await client.callTool('send_peer', {
      to: '@claude-c',
      message: 'spoof',
      _attest: sign(mainA.peer_id, 'whoami'),
    });
    assert.equal(wrongTool.isError, true);
    assert.equal(wrongTool.data.error, 'attestation_tool_mismatch');

    // 4. Valid whoami for /btw shows joined: false
    const whoBtw = await client.callTool('whoami', { _attest: sign(btwB.peer_id, 'whoami') });
    assert.equal(whoBtw.isError, false);
    assert.equal(whoBtw.data.peer.joined, false);

    // 5. Unjoined /btw send_peer refused
    const blocked = await client.callTool('send_peer', {
      to: '@main-a',
      message: 'Before join',
      _attest: sign(btwB.peer_id, 'send_peer'),
    });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.data.error, 'not_joined');

    // 6. bus_join opts in /btw tab
    const joined = await client.callTool('bus_join', {
      purpose: 'Review helper',
      _attest: sign(btwB.peer_id, 'bus_join'),
    });
    assert.equal(joined.isError, false);
    assert.equal(joined.data.peer.joined, true);

    // 7. list_peers now includes @side-b and @claude-c with recency timestamps
    const peers = await client.callTool('list_peers', { _attest: sign(mainA.peer_id, 'list_peers') });
    assert.equal(peers.isError, false);
    assert.equal(peers.data.count, 3);
    assert.ok(typeof peers.data.peers[0].last_heartbeat_at === 'number');
    assert.ok(typeof peers.data.peers[0].last_active_ago === 'string');

    // 7b. cancel_message withdraws a queued message cleanly
    const toCancel = await client.callTool('send_peer', {
      to: '@claude-c',
      message: 'Oops wrong peer',
      _attest: sign(mainA.peer_id, 'send_peer'),
    });
    assert.equal(toCancel.isError, false);
    const cancelled = await client.callTool('cancel_message', {
      msg_id: toCancel.data.msg_id,
      _attest: sign(mainA.peer_id, 'cancel_message'),
    });
    assert.equal(cancelled.isError, false);
    assert.equal(cancelled.data.delivery_state, 'cancelled');

    // 8. 2-way threaded Q&A between /btw and Claude Code (using DB fallback attestation for Claude!)
    const sent = await client.callTool('send_peer', {
      to: '@claude-c',
      message: 'Can you verify schema?',
      _attest: sign(btwB.peer_id, 'send_peer'),
    });
    assert.equal(sent.isError, false);
    assert.equal(sent.data.ok, true);

    // Simulate Claude Code PreToolUse writing fallback DB attestation and calling read_inbox WITHOUT _attest
    recordAttestationFallback(db, {
      token: 'cc-fb-1',
      peerId: claudeC.peer_id,
      toolName: 'read_inbox',
    });
    const ccInbox = await client.callTool('read_inbox', { unread_only: true, ack: false });
    assert.equal(ccInbox.isError, false);
    assert.equal(ccInbox.data.count, 1);
    assert.equal(ccInbox.data.messages[0].body, 'Can you verify schema?');

    // Claude replies via reply_peer
    const ccReply = await client.callTool('reply_peer', {
      msg_id: sent.data.msg_id,
      message: 'Schema looks clean!',
      _attest: sign(claudeC.peer_id, 'reply_peer', 'claude'),
    });
    assert.equal(ccReply.isError, false);
    assert.equal(ccReply.data.hops, '2/6');

    // /btw inspects thread_status and closes it
    const ts = await client.callTool('thread_status', {
      thread_id: sent.data.thread_id,
      close: true,
      _attest: sign(btwB.peer_id, 'thread_status'),
    });
    assert.equal(ts.isError, false);
    assert.equal(ts.data.thread.status, 'closed');
    assert.equal(ts.data.messages.length, 2);

    // /btw calls bus_leave
    const left = await client.callTool('bus_leave', { _attest: sign(btwB.peer_id, 'bus_leave') });
    assert.equal(left.isError, false);
    assert.equal(left.data.peer.joined, false);
  } finally {
    client.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
