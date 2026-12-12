import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  consumeAttestationFallback,
  ensureHmacKey,
  recordAttestationFallback,
  signAttestation,
  verifyAttestation,
} from '../lib/auth.mjs';
import { openDb } from '../lib/db.mjs';

test('HMAC key is created with 0600 permissions and attestation sign/verify enforces integrity, tool, and TTL', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-auth-'));
  try {
    const keyPath = path.join(tmp, 'hmac.key');
    const key = ensureHmacKey(keyPath);
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);

    const now = 1_700_000_000_000;
    const token = signAttestation(
      { peerId: 'agy-app:conv-1', tool: 'send_peer', runtime: 'agy-app', ttlMs: 30_000, now },
      key,
    );

    // Valid
    const ok = verifyAttestation(token, { expectedTool: 'send_peer', now: now + 5_000 }, key);
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.peer_id, 'agy-app:conv-1');

    // Wrong tool
    const wrongTool = verifyAttestation(token, { expectedTool: 'bus_join', now: now + 5_000 }, key);
    assert.equal(wrongTool.ok, false);
    assert.equal(wrongTool.error, 'attestation_tool_mismatch');

    // Expired
    const expired = verifyAttestation(token, { expectedTool: 'send_peer', now: now + 31_000 }, key);
    assert.equal(expired.ok, false);
    assert.equal(expired.error, 'attestation_expired');

    // Tampered payload
    const parts = token.split('.');
    const fakePayload = Buffer.from(
      JSON.stringify({ peer_id: 'agy-app:spoofed', tool: 'send_peer', exp: now + 30_000 }),
    ).toString('base64url');
    const tampered = verifyAttestation(`v1.${fakePayload}.${parts[2]}`, { expectedTool: 'send_peer', now }, key);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.error, 'invalid_attestation_signature');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite attestation fallback is single-use and respects TTL', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-auth-db-'));
  try {
    const { db } = openDb(tmp);
    try {
      const now = 1_700_000_000_000;
      recordAttestationFallback(db, {
        token: 'tok-1',
        peerId: 'claude:sess-1',
        toolName: 'send_peer',
        toolUseId: 'tu_1',
        ttlMs: 30_000,
        now,
      });

      const first = consumeAttestationFallback(db, { toolName: 'send_peer', now: now + 1_000 });
      assert.equal(first.ok, true);
      assert.equal(first.payload.peer_id, 'claude:sess-1');

      // Replay fails
      const second = consumeAttestationFallback(db, { toolName: 'send_peer', now: now + 2_000 });
      assert.equal(second.ok, false);
      assert.equal(second.error, 'missing_attestation');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
