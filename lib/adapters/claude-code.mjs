import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';

const notifiedMsgIds = new Set();

function defaultReadProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync('/bin/ps', ['-o', 'ppid=,command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return null;
    const match = out.match(/^(\d+)\s+(.+)$/);
    if (!match) return null;
    return {
      pid,
      ppid: Number(match[1]),
      command: match[2].trim(),
    };
  } catch {
    return null;
  }
}

function isClaudeExecutableCommand(command) {
  if (!command || typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const exe = path.basename(tokens[0] || '').toLowerCase();
  if (exe === 'claude') return true;
  if ((exe === 'node' || exe === 'bun') && tokens[1]) {
    const script = tokens[1].toLowerCase();
    if (script.includes('agy-peers')) return false;
    if (script.includes('claude-code') || /(?:^|\/)claude(?:\.m?js)?$/.test(script)) {
      return true;
    }
  }
  return false;
}

/**
 * Walk parent PIDs to find the enclosing Claude Code host process.
 * Returns `{ pid, ppid, command }` or `null`.
 */
export function findAncestorClaudeProcess({
  startPid = process.ppid,
  maxDepth = 8,
  readProcessInfo = defaultReadProcessInfo,
} = {}) {
  let pid = Number(startPid);
  const seen = new Set();
  for (let depth = 0; depth < maxDepth && Number.isInteger(pid) && pid > 1; depth++) {
    if (seen.has(pid)) break;
    seen.add(pid);
    const info = readProcessInfo(pid);
    if (!info) break;
    if (isClaudeExecutableCommand(info.command)) {
      return info;
    }
    pid = info.ppid;
  }
  return null;
}

/**
 * Return true iff a Claude Code CLI command line explicitly enabled channels for `serverName`
 * via official `--dangerously-load-development-channels` or `--channels` flags.
 */
export function isClaudeChannelCommand(command, serverName = 'agy-peers') {
  if (!command || typeof command !== 'string') return false;
  const tokens = command.trim().split(/\s+/);
  const escaped = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-_]');
  const matchTokenRe = new RegExp(`^(?:server:|plugin:)?${escaped}(?:@.*)?$`, 'i');

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let values = [];
    if (tok === '--dangerously-load-development-channels' || tok === '--channels') {
      let j = i + 1;
      while (j < tokens.length && !tokens[j].startsWith('-')) {
        values.push(...tokens[j].split(','));
        j++;
      }
      i = j - 1;
    } else if (
      tok.startsWith('--dangerously-load-development-channels=') ||
      tok.startsWith('--channels=')
    ) {
      const rhs = tok.slice(tok.indexOf('=') + 1);
      values.push(...rhs.split(','));
    } else {
      continue;
    }

    for (const v of values) {
      const cleaned = v.replace(/^['"]|['"]$/g, '').trim();
      if (cleaned && matchTokenRe.test(cleaned)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Claude Code delivery adapter:
 * Active Claude sessions claim unread messages directly via UserPromptSubmit / PostToolUse / Stop hooks.
 * Channel-enabled Claude CLI sessions receive push-wake directly from agy-peers-mcp via notifications/claude/channel.
 * Idle hook-only Claude sessions remain `queued` until active, optionally emitting a local
 * macOS notification so the user knows a peer message is waiting.
 */
export function notifyClaudePending({ msgId, fromAlias, toAlias, notify = process.env.AGY_PEERS_NO_NOTIFY !== '1' }) {
  if (!notify || process.platform !== 'darwin') {
    return { ok: true, notified: false, mode: 'queued_until_active' };
  }
  if (notifiedMsgIds.has(msgId)) {
    return { ok: true, notified: false, mode: 'queued_until_active' };
  }
  notifiedMsgIds.add(msgId);
  if (notifiedMsgIds.size > 1000) {
    notifiedMsgIds.clear();
  }
  const safeFrom = String(fromAlias || 'peer').replace(/["\\]/g, '');
  const safeTo = String(toAlias || 'claude').replace(/["\\]/g, '');
  const script = `display notification "Peer message from @${safeFrom} waiting for @${safeTo}" with title "agy-peers"`;
  try {
    const child = execFile('/usr/bin/osascript', ['-e', script], { timeout: 3_000 });
    child.unref?.();
  } catch {
    // non-fatal
  }
  return { ok: true, notified: true, mode: 'queued_until_active' };
}
