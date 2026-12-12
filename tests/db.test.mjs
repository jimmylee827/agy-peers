import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getControl, makeId, openDb, setControl, withImmediateTransaction } from '../lib/db.mjs';

test('openDb creates 0700 dir, 0600 WAL bus.db, and schema tables', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-db-'));
  try {
    const { db, paths } = openDb(tmp);
    try {
      const dirMode = fs.statSync(paths.homeDir).mode & 0o777;
      const dbMode = fs.statSync(paths.dbPath).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(dbMode, 0o600);

      const jm = db.prepare('PRAGMA journal_mode').get();
      assert.equal(Object.values(jm)[0].toLowerCase(), 'wal');

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      for (const expected of ['peers', 'threads', 'messages', 'controls', 'attestations', 'wake_events']) {
        assert.ok(tables.includes(expected), `missing table ${expected}`);
      }
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('withImmediateTransaction commits and rolls back atomically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-txn-'));
  try {
    const { db } = openDb(tmp);
    try {
      withImmediateTransaction(db, () => {
        setControl(db, 'k1', 'v1');
      });
      assert.equal(getControl(db, 'k1'), 'v1');

      assert.throws(() => {
        withImmediateTransaction(db, () => {
          setControl(db, 'k1', 'v2');
          throw new Error('boom');
        });
      }, /boom/);
      assert.equal(getControl(db, 'k1'), 'v1');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('makeId produces unique lexicographically sortable IDs', () => {
  const a = makeId('msg', 1_700_000_000_000);
  const b = makeId('msg', 1_700_000_000_001);
  assert.ok(a.startsWith('msg_'));
  assert.ok(a < b);
  assert.notEqual(makeId('msg', 1_700_000_000_000), makeId('msg', 1_700_000_000_000));
});
