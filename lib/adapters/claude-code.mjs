import { execFile } from 'node:child_process';

const notifiedMsgIds = new Set();

/**
 * Claude Code delivery adapter:
 * Active Claude sessions claim unread messages directly via UserPromptSubmit / Stop hooks.
 * Idle Claude sessions remain `queued` (hook_only) until active, optionally emitting a local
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
