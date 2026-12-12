import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureHomeDirs, getPaths } from './config.mjs';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peers (
  peer_id TEXT PRIMARY KEY,
  native_id TEXT NOT NULL,
  runtime TEXT NOT NULL CHECK (runtime IN ('agy-app', 'agy-cli', 'claude')),
  agent_type TEXT NOT NULL CHECK (agent_type IN ('main', 'subagent', 'side_question')),
  parent_peer_id TEXT,
  root_peer_id TEXT,
  alias TEXT UNIQUE,
  alias_custom INTEGER NOT NULL DEFAULT 0 CHECK (alias_custom IN (0, 1)),
  title TEXT,
  purpose TEXT,
  cwd TEXT,
  workspace_paths TEXT,
  model TEXT,
  joined INTEGER NOT NULL CHECK (joined IN (0, 1)),
  run_state TEXT NOT NULL CHECK (run_state IN ('running', 'idle', 'dead')),
  wake_capability TEXT NOT NULL CHECK (wake_capability IN ('agentapi', 'parent_relay', 'cli_resume', 'claude_channel', 'hook_only')),
  last_heartbeat_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peers_runtime_state
  ON peers(runtime, run_state, joined);

CREATE INDEX IF NOT EXISTS idx_peers_native
  ON peers(native_id);

CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  subject TEXT,
  created_by TEXT NOT NULL,
  max_hops INTEGER NOT NULL DEFAULT 6,
  hop_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paused', 'budget_exhausted', 'closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  msg_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  reply_to TEXT,
  from_peer_id TEXT NOT NULL,
  to_peer_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('request', 'reply', 'fyi')),
  wake_policy TEXT NOT NULL CHECK (wake_policy IN ('auto', 'passive')),
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  delivery_state TEXT NOT NULL CHECK (
    delivery_state IN (
      'queued',
      'claiming',
      'delivered_hook',
      'delivered_agentapi',
      'delivered_relay',
      'delivered_cli',
      'delivered_channel',
      'acked',
      'dead_letter',
      'cancelled'
    )
  ),
  claim_owner TEXT,
  claim_expires_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  acked_at INTEGER,
  FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_delivery
  ON messages(delivery_state, wake_policy, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_messages_recipient
  ON messages(to_peer_id, delivery_state, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_thread
  ON messages(thread_id, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_dedupe
  ON messages(content_hash, created_at);

CREATE TABLE IF NOT EXISTS controls (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attestations (
  token TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_use_id TEXT,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attestations_exp
  ON attestations(expires_at);

CREATE TABLE IF NOT EXISTS wake_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_peer_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wake_events_peer_time
  ON wake_events(to_peer_id, created_at);

CREATE TABLE IF NOT EXISTS channel_bindings (
  host_pid INTEGER PRIMARY KEY,
  peer_id TEXT NOT NULL,
  cwd TEXT,
  updated_at INTEGER NOT NULL
);
`;

export function makeId(prefix, now = Date.now()) {
  const ts = now.toString(36).padStart(9, '0');
  const rnd = crypto.randomBytes(6).toString('hex');
  return `${prefix}_${ts}_${rnd}`;
}

export function openDb(overrideHome) {
  const paths = ensureHomeDirs(getPaths(overrideHome));
  const db = new DatabaseSync(paths.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);

  // Record v1..v4 migrations and upgrade existing databases safely
  const v1 = db.prepare('SELECT version FROM schema_migrations WHERE version = 1').get();
  if (!v1) {
    const now = Date.now();
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(now);
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(now);
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?)').run(now);
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?)').run(now);
  } else {
    const v2 = db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get();
    if (!v2) {
      migrateMessagesToV2(db);
    }
    const v3 = db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get();
    if (!v3) {
      migratePeersToV3(db);
    }
    const v4 = db.prepare('SELECT version FROM schema_migrations WHERE version = 4').get();
    if (!v4) {
      migrateToV4ClaudeChannel(db);
    }
  }

  // Enforce 0600 on database file
  try {
    if (fs.existsSync(paths.dbPath)) {
      fs.chmodSync(paths.dbPath, 0o600);
    }
  } catch {
    // ignore
  }

  return { db, paths };
}

function migrateMessagesToV2(db) {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    withImmediateTransaction(db, () => {
      const already = db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get();
      if (already) return;
      db.exec(`
        CREATE TABLE messages_v2 (
          msg_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          reply_to TEXT,
          from_peer_id TEXT NOT NULL,
          to_peer_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('request', 'reply', 'fyi')),
          wake_policy TEXT NOT NULL CHECK (wake_policy IN ('auto', 'passive')),
          body TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          delivery_state TEXT NOT NULL CHECK (
            delivery_state IN (
              'queued',
              'claiming',
              'delivered_hook',
              'delivered_agentapi',
              'delivered_relay',
              'delivered_cli',
              'acked',
              'dead_letter',
              'cancelled'
            )
          ),
          claim_owner TEXT,
          claim_expires_at INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          acked_at INTEGER,
          FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
        );
        INSERT INTO messages_v2 SELECT * FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_v2 RENAME TO messages;
        CREATE INDEX IF NOT EXISTS idx_messages_delivery ON messages(delivery_state, wake_policy, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(to_peer_id, delivery_state, created_at);
        CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_messages_dedupe ON messages(content_hash, created_at);
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(Date.now());
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migratePeersToV3(db) {
  withImmediateTransaction(db, () => {
    const already = db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get();
    if (already) return;
    const cols = db.prepare('PRAGMA table_info(peers)').all().map((c) => c.name);
    if (!cols.includes('alias_custom')) {
      db.exec('ALTER TABLE peers ADD COLUMN alias_custom INTEGER NOT NULL DEFAULT 0');
    }
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?)').run(Date.now());
  });
}

function migrateToV4ClaudeChannel(db) {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    withImmediateTransaction(db, () => {
      const already = db.prepare('SELECT version FROM schema_migrations WHERE version = 4').get();
      if (already) return;
      db.exec(`
        CREATE TABLE peers_v4 (
          peer_id TEXT PRIMARY KEY,
          native_id TEXT NOT NULL,
          runtime TEXT NOT NULL CHECK (runtime IN ('agy-app', 'agy-cli', 'claude')),
          agent_type TEXT NOT NULL CHECK (agent_type IN ('main', 'subagent', 'side_question')),
          parent_peer_id TEXT,
          root_peer_id TEXT,
          alias TEXT UNIQUE,
          alias_custom INTEGER NOT NULL DEFAULT 0 CHECK (alias_custom IN (0, 1)),
          title TEXT,
          purpose TEXT,
          cwd TEXT,
          workspace_paths TEXT,
          model TEXT,
          joined INTEGER NOT NULL CHECK (joined IN (0, 1)),
          run_state TEXT NOT NULL CHECK (run_state IN ('running', 'idle', 'dead')),
          wake_capability TEXT NOT NULL CHECK (wake_capability IN ('agentapi', 'parent_relay', 'cli_resume', 'claude_channel', 'hook_only')),
          last_heartbeat_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO peers_v4 (
          peer_id, native_id, runtime, agent_type, parent_peer_id, root_peer_id,
          alias, alias_custom, title, purpose, cwd, workspace_paths, model,
          joined, run_state, wake_capability, last_heartbeat_at, created_at, updated_at
        )
        SELECT
          peer_id, native_id, runtime, agent_type, parent_peer_id, root_peer_id,
          alias, alias_custom, title, purpose, cwd, workspace_paths, model,
          joined, run_state, wake_capability, last_heartbeat_at, created_at, updated_at
        FROM peers;
        DROP TABLE peers;
        ALTER TABLE peers_v4 RENAME TO peers;
        CREATE INDEX IF NOT EXISTS idx_peers_runtime_state ON peers(runtime, run_state, joined);
        CREATE INDEX IF NOT EXISTS idx_peers_native ON peers(native_id);

        CREATE TABLE messages_v4 (
          msg_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          reply_to TEXT,
          from_peer_id TEXT NOT NULL,
          to_peer_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('request', 'reply', 'fyi')),
          wake_policy TEXT NOT NULL CHECK (wake_policy IN ('auto', 'passive')),
          body TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          delivery_state TEXT NOT NULL CHECK (
            delivery_state IN (
              'queued',
              'claiming',
              'delivered_hook',
              'delivered_agentapi',
              'delivered_relay',
              'delivered_cli',
              'delivered_channel',
              'acked',
              'dead_letter',
              'cancelled'
            )
          ),
          claim_owner TEXT,
          claim_expires_at INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          acked_at INTEGER,
          FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
        );
        INSERT INTO messages_v4 SELECT * FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_v4 RENAME TO messages;
        CREATE INDEX IF NOT EXISTS idx_messages_delivery ON messages(delivery_state, wake_policy, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(to_peer_id, delivery_state, created_at);
        CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_messages_dedupe ON messages(content_hash, created_at);

        CREATE TABLE IF NOT EXISTS channel_bindings (
          host_pid INTEGER PRIMARY KEY,
          peer_id TEXT NOT NULL,
          cwd TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?)').run(Date.now());
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

export function withImmediateTransaction(db, fn, maxRetries = 8) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (isBusyError(err) && attempt < maxRetries - 1) {
        sleepSync(5 + Math.floor(Math.random() * 15));
        lastErr = err;
        continue;
      }
      throw err;
    }

    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      if (isBusyError(err) && attempt < maxRetries - 1) {
        sleepSync(5 + Math.floor(Math.random() * 15));
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function isBusyError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked');
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

export function getControl(db, key, defaultValue = null) {
  const row = db.prepare('SELECT value FROM controls WHERE key = ?').get(key);
  return row ? row.value : defaultValue;
}

export function setControl(db, key, value, now = Date.now()) {
  db.prepare(
    `INSERT INTO controls (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, String(value), now);
}
