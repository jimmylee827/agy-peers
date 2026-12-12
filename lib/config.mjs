import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const INLINE_BODY_LIMIT = 8192;
export const DEFAULT_MAX_HOPS = 6;
export const HARD_MAX_HOPS = 12;
export const DEDUPE_WINDOW_MS = 60_000;
export const WAKE_RATE_LIMIT = 8;
export const WAKE_RATE_WINDOW_MS = 300_000;
export const RUNNING_GRACE_MS = 3_000;
export const CLAIM_LEASE_MS = 30_000;
export const MAX_DELIVERY_ATTEMPTS = 3;
export const RETRY_BACKOFF_MS = [2_000, 8_000, 30_000];
export const ATTEST_TTL_MS = 30_000;
export const STALE_RUNNING_MS = 120_000;
export const DAEMON_POLL_MS = 500;
export const RECONCILE_INTERVAL_MS = 30_000;

export const MCP_TOOL_NAMES = Object.freeze([
  'whoami',
  'bus_join',
  'bus_leave',
  'register_peer',
  'list_peers',
  'send_peer',
  'reply_peer',
  'cancel_message',
  'read_inbox',
  'await_reply',
  'thread_status',
]);

export function getPaths(overrideHome) {
  const homeDir = path.resolve(
    overrideHome || process.env.AGY_PEERS_HOME || path.join(os.homedir(), '.agy-peers'),
  );
  return {
    homeDir,
    dbPath: path.join(homeDir, 'bus.db'),
    hmacKeyPath: path.join(homeDir, 'hmac.key'),
    attachmentsDir: path.join(homeDir, 'attachments'),
    pauseFile: path.join(homeDir, 'PAUSED'),
    logsDir: path.join(homeDir, 'logs'),
  };
}

export function ensureHomeDirs(paths = getPaths()) {
  for (const dir of [paths.homeDir, paths.attachmentsDir, paths.logsDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod issues on unusual filesystems
    }
  }
  return paths;
}

function firstExisting(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // continue
    }
  }
  return null;
}

export function resolveBinaries() {
  const home = os.homedir();
  const agentapiApp = firstExisting([
    process.env.AGY_PEERS_AGENTAPI_BIN,
    path.join(home, '.gemini/antigravity/bin/agentapi'),
    path.join(home, '.gemini/antigravity-ide/bin/agentapi'),
  ]);
  const agentapiCli = firstExisting([
    path.join(home, '.gemini/antigravity-cli/bin/agentapi'),
  ]);
  const agy = firstExisting([
    process.env.AGY_PEERS_AGY_BIN,
    path.join(home, '.gemini/bin/agy'),
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
  ]);
  const claude = firstExisting([
    process.env.AGY_PEERS_CLAUDE_BIN,
    path.join(home, '.local/bin/claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ]);
  const node = process.execPath || firstExisting([
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
  ]);
  return {
    node,
    agentapiApp,
    agentapiCli,
    agy,
    claude,
  };
}
