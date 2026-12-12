import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/agy-peers.mjs');

function runCli(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { exitCode: 0, stdout, json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = err.stdout?.toString?.('utf8') || '';
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { exitCode: err.status ?? 1, stdout, stderr: err.stderr?.toString?.('utf8') || '', json };
  }
}

test('CLI commands support --json end-to-end with full parity', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-cli-'));
  const env = { AGY_PEERS_HOME: tmp };
  try {
    const init = runCli(['init', '--json'], env);
    assert.equal(init.exitCode, 0);
    assert.equal(init.json.ok, true);

    const regA = runCli(['register', 'conv-a', '--runtime', 'agy-app', '--type', 'main', '--alias', 'alpha', '--json'], env);
    assert.equal(regA.exitCode, 0);
    assert.equal(regA.json.peer.alias, 'alpha');

    const regBtw = runCli(['register', 'conv-btw', '--runtime', 'agy-app', '--type', 'side_question', '--alias', 'side', '--json'], env);
    assert.equal(regBtw.exitCode, 0);
    assert.equal(regBtw.json.peer.joined, false);

    // Send to unjoined /btw fails via CLI
    const failSend = runCli(['send', '@side', 'Hi', '--from', '@alpha', '--json'], env);
    assert.equal(failSend.exitCode, 1);
    assert.equal(failSend.json.error, 'recipient_not_joined');

    // Join /btw via CLI
    const joined = runCli(['join', '@side', '--purpose', 'Review helper', '--json'], env);
    assert.equal(joined.exitCode, 0);
    assert.equal(joined.json.peer.joined, true);

    // Send & reply
    const sent = runCli(['send', '@side', 'Please check diff', '--from', '@alpha', '--json'], env);
    assert.equal(sent.exitCode, 0);
    assert.equal(sent.json.ok, true);

    // Send and immediately cancel a mistaken message via CLI
    const mistaken = runCli(['send', '@side', 'Mistaken ping', '--from', '@alpha', '--json'], env);
    assert.equal(mistaken.exitCode, 0);
    const cancelled = runCli(['cancel', mistaken.json.msg_id, '--json'], env);
    assert.equal(cancelled.exitCode, 0);
    assert.equal(cancelled.json.delivery_state, 'cancelled');

    const inbox = runCli(['inbox', '@side', '--unread', '--json'], env);
    assert.equal(inbox.exitCode, 0);
    assert.equal(inbox.json.count, 1);
    assert.equal(inbox.json.messages[0].body, 'Please check diff');

    const replied = runCli(['reply', sent.json.msg_id, 'Looks good', '--from', '@side', '--json'], env);
    assert.equal(replied.exitCode, 0);
    assert.equal(replied.json.ok, true);

    const threadShow = runCli(['thread', 'show', sent.json.thread_id, '--json'], env);
    assert.equal(threadShow.exitCode, 0);
    assert.equal(threadShow.json.messages.length, 2);

    const extended = runCli(['thread', 'extend', sent.json.thread_id, '+4', '--json'], env);
    assert.equal(extended.exitCode, 0);
    assert.equal(extended.json.thread.max_hops, 10);

    const paused = runCli(['pause', 'maintenance', '--json'], env);
    assert.equal(paused.exitCode, 0);
    assert.equal(paused.json.paused, true);

    const resumed = runCli(['resume', '--json'], env);
    assert.equal(resumed.exitCode, 0);
    assert.equal(resumed.json.paused, false);

    const doc = runCli(['doctor', '--json'], env);
    assert.equal(doc.json.checks.sqlite.ok, true);
    assert.equal(doc.json.checks.security.hmac_key_exists, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
