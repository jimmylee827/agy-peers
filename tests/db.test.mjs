import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('openDb migrates an existing v1 database to v2 preserving rows and enabling cancelled state', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-mig-'));
  try {
    const dbPath = path.join(tmp, 'bus.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1000);
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY, subject TEXT, created_by TEXT NOT NULL,
        max_hops INTEGER NOT NULL DEFAULT 6, hop_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES ('thr_1', NULL, 'agy-app:a', 6, 1, 'open', 1000, 1000);
      CREATE TABLE messages (
        msg_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, reply_to TEXT,
        from_peer_id TEXT NOT NULL, to_peer_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('request', 'reply', 'fyi')),
        wake_policy TEXT NOT NULL CHECK (wake_policy IN ('auto', 'passive')),
        body TEXT NOT NULL, content_hash TEXT NOT NULL,
        delivery_state TEXT NOT NULL CHECK (
          delivery_state IN ('queued','claiming','delivered_hook','delivered_agentapi','delivered_relay','delivered_cli','acked','dead_letter')
        ),
        claim_owner TEXT, claim_expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at INTEGER NOT NULL, delivered_at INTEGER, acked_at INTEGER,
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
      );
      INSERT INTO messages VALUES ('msg_1','thr_1',NULL,'agy-app:a','agy-app:b','request','auto','hi','h1','queued',NULL,NULL,0,0,NULL,1000,NULL,NULL);
    `);
    raw.close();

    const { db } = openDb(tmp);
    try {
      const v2 = db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get();
      assert.equal(v2?.version, 2);
      const row = db.prepare('SELECT * FROM messages WHERE msg_id = ?').get('msg_1');
      assert.equal(row.body, 'hi');
      db.prepare("UPDATE messages SET delivery_state = 'cancelled' WHERE msg_id = ?").run('msg_1');
      assert.equal(db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get('msg_1').delivery_state, 'cancelled');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('openDb migrates an existing v3 database to v4 enabling claude_channel, delivered_channel, and channel_bindings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-mig-v4-'));
  try {
    const dbPath = path.join(tmp, 'bus.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 1000), (2, 1000), (3, 1000);
      CREATE TABLE peers (
        peer_id TEXT PRIMARY KEY, native_id TEXT NOT NULL,
        runtime TEXT NOT NULL CHECK (runtime IN ('agy-app', 'agy-cli', 'claude')),
        agent_type TEXT NOT NULL CHECK (agent_type IN ('main', 'subagent', 'side_question')),
        parent_peer_id TEXT, root_peer_id TEXT, alias TEXT UNIQUE,
        alias_custom INTEGER NOT NULL DEFAULT 0 CHECK (alias_custom IN (0, 1)),
        title TEXT, purpose TEXT, cwd TEXT, workspace_paths TEXT, model TEXT,
        joined INTEGER NOT NULL CHECK (joined IN (0, 1)),
        run_state TEXT NOT NULL CHECK (run_state IN ('running', 'idle', 'dead')),
        wake_capability TEXT NOT NULL CHECK (wake_capability IN ('agentapi', 'parent_relay', 'cli_resume', 'hook_only')),
        last_heartbeat_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO peers VALUES ('claude:s1','s1','claude','main',NULL,NULL,'cc-s1',0,'Chat',NULL,'/tmp/p','[]',NULL,1,'idle','hook_only',1000,1000,1000);
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY, subject TEXT, created_by TEXT NOT NULL,
        max_hops INTEGER NOT NULL DEFAULT 6, hop_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES ('thr_v3', NULL, 'agy-app:a', 6, 1, 'open', 1000, 1000);
      CREATE TABLE messages (
        msg_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, reply_to TEXT,
        from_peer_id TEXT NOT NULL, to_peer_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('request', 'reply', 'fyi')),
        wake_policy TEXT NOT NULL CHECK (wake_policy IN ('auto', 'passive')),
        body TEXT NOT NULL, content_hash TEXT NOT NULL,
        delivery_state TEXT NOT NULL CHECK (
          delivery_state IN ('queued','claiming','delivered_hook','delivered_agentapi','delivered_relay','delivered_cli','acked','dead_letter','cancelled')
        ),
        claim_owner TEXT, claim_expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at INTEGER NOT NULL, delivered_at INTEGER, acked_at INTEGER,
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
      );
      INSERT INTO messages VALUES ('msg_v3','thr_v3',NULL,'agy-app:a','claude:s1','request','auto','hello','h3','queued',NULL,NULL,0,0,NULL,1000,NULL,NULL);
    `);
    raw.close();

    const { db } = openDb(tmp);
    try {
      const v4 = db.prepare('SELECT version FROM schema_migrations WHERE version = 4').get();
      assert.equal(v4?.version, 4);

      // Existing rows preserved and new CHECK values accepted
      db.prepare("UPDATE peers SET wake_capability = 'claude_channel' WHERE peer_id = ?").run('claude:s1');
      assert.equal(
        db.prepare('SELECT wake_capability FROM peers WHERE peer_id = ?').get('claude:s1').wake_capability,
        'claude_channel',
      );

      db.prepare("UPDATE messages SET delivery_state = 'delivered_channel' WHERE msg_id = ?").run('msg_v3');
      assert.equal(
        db.prepare('SELECT delivery_state FROM messages WHERE msg_id = ?').get('msg_v3').delivery_state,
        'delivered_channel',
      );

      db.prepare('INSERT INTO channel_bindings (host_pid, peer_id, cwd, updated_at) VALUES (4242, ?, ?, 2000)').run(
        'claude:s1',
        '/tmp/p',
      );
      const binding = db.prepare('SELECT * FROM channel_bindings WHERE host_pid = 4242').get();
      assert.equal(binding.peer_id, 'claude:s1');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
