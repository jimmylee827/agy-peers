import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPaths, resolveBinaries } from './config.mjs';
import { openDb } from './db.mjs';
import { getPauseState } from './bus.mjs';

function checkFileExists(p) {
  try {
    return Boolean(p && fs.existsSync(p));
  } catch {
    return false;
  }
}

function readJsonSafe(p) {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export async function runDoctor({ overrideHome = null, live = false } = {}) {
  const paths = getPaths(overrideHome);
  const bins = resolveBinaries();
  const home = os.homedir();

  const checks = {
    node: {
      ok: Number(process.versions.node.split('.')[0]) >= 22,
      version: process.versions.node,
      path: bins.node,
    },
    sqlite: {
      ok: false,
      db_path: paths.dbPath,
      journal_mode: null,
      integrity: null,
      error: null,
    },
    security: {
      hmac_key_exists: checkFileExists(paths.hmacKeyPath),
      hmac_key_mode: null,
      db_mode: null,
    },
    binaries: {
      agentapi_app: { path: bins.agentapiApp, ok: checkFileExists(bins.agentapiApp) },
      agentapi_cli: { path: bins.agentapiCli, ok: checkFileExists(bins.agentapiCli) },
      agy: { path: bins.agy, ok: checkFileExists(bins.agy) },
      claude: { path: bins.claude, ok: checkFileExists(bins.claude) },
    },
    install: {
      cli_symlink: checkFileExists(path.join(home, '.local/bin/agy-peers')),
      agy_plugin: checkFileExists(path.join(home, '.gemini/config/plugins/agy-peers/plugin.json')),
      agy_sidecar_enabled: false,
      shared_skill: checkFileExists(path.join(home, '.claude/skills/agy-peers/SKILL.md')),
      claude_mcp_registered: false,
      claude_hooks_registered: false,
    },
    bus: {
      paused: false,
      pause_reason: '',
      peers_total: 0,
      peers_joined: 0,
      peers_running: 0,
      messages_queued: 0,
      messages_claiming: 0,
      messages_dead_letter: 0,
    },
  };

  // Check DB & bus stats (only open if DB exists or if init requested; avoid side effects if absent)
  if (checkFileExists(paths.dbPath)) {
    try {
      const { db } = openDb(overrideHome);
      try {
        const jm = db.prepare('PRAGMA journal_mode').get();
        const integrity = db.prepare('PRAGMA quick_check').get();
        checks.sqlite.journal_mode = jm ? Object.values(jm)[0] : null;
        checks.sqlite.integrity = integrity ? Object.values(integrity)[0] : null;
        checks.sqlite.ok = checks.sqlite.integrity === 'ok';

        const ps = getPauseState(db, paths);
        checks.bus.paused = ps.paused;
        checks.bus.pause_reason = ps.reason;
        checks.bus.peers_total = db.prepare('SELECT COUNT(*) AS c FROM peers').get().c;
        checks.bus.peers_joined = db.prepare('SELECT COUNT(*) AS c FROM peers WHERE joined = 1').get().c;
        checks.bus.peers_running = db.prepare("SELECT COUNT(*) AS c FROM peers WHERE run_state = 'running'").get().c;
        checks.bus.messages_queued = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE delivery_state = 'queued'").get().c;
        checks.bus.messages_claiming = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE delivery_state = 'claiming'").get().c;
        checks.bus.messages_dead_letter = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE delivery_state = 'dead_letter'").get().c;
      } finally {
        db.close();
      }
    } catch (err) {
      checks.sqlite.ok = false;
      checks.sqlite.error = err.message;
    }
  } else {
    checks.sqlite.ok = false;
    checks.sqlite.error = 'not_initialized (run `agy-peers init`)';
  }

  // Permissions check
  try {
    if (checkFileExists(paths.hmacKeyPath)) {
      checks.security.hmac_key_mode = (fs.statSync(paths.hmacKeyPath).mode & 0o777).toString(8);
    }
    if (checkFileExists(paths.dbPath)) {
      checks.security.db_mode = (fs.statSync(paths.dbPath).mode & 0o777).toString(8);
    }
  } catch {
    // ignore
  }

  // Inspect host config (strictly read-only, never reads credentials/secrets)
  const agyConfig = readJsonSafe(path.join(home, '.gemini/config/config.json'));
  if (agyConfig?.sidecars?.['agy-peers/delivery']?.enabled === true) {
    checks.install.agy_sidecar_enabled = true;
  }
  const claudeJson = readJsonSafe(path.join(home, '.claude.json'));
  if (claudeJson?.mcpServers?.['agy-peers']) {
    checks.install.claude_mcp_registered = true;
  }
  const claudeSettings = readJsonSafe(path.join(home, '.claude/settings.json'));
  const claudeHooksStr = claudeSettings?.hooks ? JSON.stringify(claudeSettings.hooks) : '';
  if (claudeHooksStr.includes('agy-peers')) {
    checks.install.claude_hooks_registered = true;
  }

  // Optional live LS probe when running inside Antigravity shell
  if (live && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    try {
      const res = await fetch(
        `http://${process.env.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/ListConversations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': process.env.ANTIGRAVITY_CSRF_TOKEN,
          },
          body: JSON.stringify({ pageSize: 1 }),
        },
      );
      checks.live_ls = { ok: res.ok, status: res.status, address: process.env.ANTIGRAVITY_LS_ADDRESS };
    } catch (err) {
      checks.live_ls = { ok: false, error: err.message };
    }
  }

  const healthy = checks.node.ok && checks.sqlite.ok && checks.security.hmac_key_exists && checks.binaries.agentapi_app.ok;
  return {
    ok: healthy,
    paths,
    checks,
  };
}
