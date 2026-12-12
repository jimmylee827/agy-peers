import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTEST_TTL_MS, ensureHomeDirs, getPaths } from './config.mjs';
import { withImmediateTransaction } from './db.mjs';

export function ensureHmacKey(hmacKeyPath = getPaths().hmacKeyPath) {
  const dir = path.dirname(hmacKeyPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(hmacKeyPath)) {
    const keyHex = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(hmacKeyPath, `${keyHex}\n`, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  try {
    fs.chmodSync(hmacKeyPath, 0o600);
  } catch {
    // ignore
  }
  const raw = fs.readFileSync(hmacKeyPath, 'utf8').trim();
  if (!raw || raw.length < 32) {
    throw new Error(`Invalid HMAC key at ${hmacKeyPath}`);
  }
  return Buffer.from(raw, 'utf8');
}

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

export function signAttestation({ peerId, tool, runtime, ttlMs = ATTEST_TTL_MS, now = Date.now() }, keyBuf) {
  if (!peerId || !tool) {
    throw new Error('signAttestation requires peerId and tool');
  }
  const payload = {
    peer_id: peerId,
    tool,
    runtime: runtime || 'agy-app',
    exp: now + ttlMs,
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  const payloadStr = JSON.stringify(payload);
  const payloadB64 = b64urlEncode(payloadStr);
  const sig = crypto.createHmac('sha256', keyBuf).update(payloadB64).digest('base64url');
  return `v1.${payloadB64}.${sig}`;
}

export function verifyAttestation(token, { expectedTool, now = Date.now() } = {}, keyBuf) {
  if (typeof token !== 'string' || !token.startsWith('v1.')) {
    return { ok: false, error: 'invalid_attestation_format' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, error: 'invalid_attestation_format' };
  }
  const [, payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', keyBuf).update(payloadB64).digest();
  let actualSig;
  try {
    actualSig = b64urlDecode(sigB64);
  } catch {
    return { ok: false, error: 'invalid_attestation_signature' };
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return { ok: false, error: 'invalid_attestation_signature' };
  }
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid_attestation_payload' };
  }
  if (!payload || typeof payload.peer_id !== 'string' || typeof payload.tool !== 'string') {
    return { ok: false, error: 'invalid_attestation_payload' };
  }
  if (typeof payload.exp !== 'number' || payload.exp < now) {
    return { ok: false, error: 'attestation_expired' };
  }
  if (expectedTool && payload.tool !== expectedTool) {
    return { ok: false, error: 'attestation_tool_mismatch' };
  }
  return { ok: true, payload };
}

export function recordAttestationFallback(db, { token, peerId, toolName, toolUseId = null, ttlMs = ATTEST_TTL_MS, now = Date.now() }) {
  withImmediateTransaction(db, () => {
    db.prepare('DELETE FROM attestations WHERE expires_at < ? OR used = 1').run(now - 60_000);
    db.prepare(
      `INSERT OR REPLACE INTO attestations (token, peer_id, tool_name, tool_use_id, expires_at, used, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    ).run(token, peerId, toolName, toolUseId, now + ttlMs, now);
  });
}

export function consumeAttestationFallback(db, { toolName, now = Date.now() }) {
  return withImmediateTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT token, peer_id, tool_name, tool_use_id, expires_at
         FROM attestations
         WHERE tool_name = ? AND used = 0 AND expires_at >= ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(toolName, now);
    if (!row) return { ok: false, error: 'missing_attestation' };
    const upd = db
      .prepare('UPDATE attestations SET used = 1 WHERE token = ? AND used = 0')
      .run(row.token);
    if (upd.changes !== 1) return { ok: false, error: 'attestation_replay' };
    return {
      ok: true,
      payload: {
        peer_id: row.peer_id,
        tool: row.tool_name,
        runtime: row.peer_id.split(':')[0],
        exp: row.expires_at,
        via: 'db_fallback',
      },
    };
  });
}

export function initSecurityFiles(overrideHome) {
  const paths = ensureHomeDirs(getPaths(overrideHome));
  ensureHmacKey(paths.hmacKeyPath);
  return paths;
}
