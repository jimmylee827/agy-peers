import fs from 'node:fs';
import path from 'node:path';
import { INLINE_BODY_LIMIT } from './config.mjs';

function escapeAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
}

export function spillIfNeeded(rawBody, msgId, attachmentsDir) {
  const text = String(rawBody ?? '');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= INLINE_BODY_LIMIT) {
    return { body: text, spilled: false, attachmentPath: null, byteLength: bytes };
  }
  if (!fs.existsSync(attachmentsDir)) {
    fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
  }
  const attachmentPath = path.join(attachmentsDir, `${msgId}.md`);
  fs.writeFileSync(attachmentPath, text, { mode: 0o600 });
  try {
    fs.chmodSync(attachmentPath, 0o600);
  } catch {
    // ignore
  }
  const previewMax = 4096;
  let preview = Buffer.from(text, 'utf8').subarray(0, previewMax).toString('utf8');
  // Avoid broken trailing replacement char from multi-byte UTF-8 slice
  preview = preview.replace(/\uFFFD+$/, '');
  const inlineBody = `${preview}\n\n[Truncated: full ${bytes}-byte message saved to ${attachmentPath} — inspect with read_file if needed.]`;
  return {
    body: inlineBody,
    spilled: true,
    attachmentPath,
    byteLength: bytes,
  };
}

export function formatPeerMessage({ msg, fromPeer, toPeer = null, thread }) {
  const fromAlias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
  const fromType = fromPeer?.agent_type || 'main';
  const hopCount = thread?.hop_count ?? 1;
  const maxHops = thread?.max_hops ?? 6;
  const budgetLeft = Math.max(0, maxHops - hopCount);
  const expectReply = msg.kind === 'request' && budgetLeft > 0;
  const fromTitleAttr = fromPeer?.title ? `\n  from_title="${escapeAttr(fromPeer.title)}"` : '';

  const lines = [
    '<peer_message',
    `  msg_id="${escapeAttr(msg.msg_id)}"`,
    `  thread_id="${escapeAttr(msg.thread_id)}"`,
    `  from="${escapeAttr(fromAlias)}"`,
    `  from_id="${escapeAttr(msg.from_peer_id)}"`,
    `  from_type="${escapeAttr(fromType)}"${fromTitleAttr}`,
    `  kind="${escapeAttr(msg.kind)}"`,
    `  hops="${hopCount}/${maxHops}"`,
    `  expect_reply="${expectReply ? 'true' : 'false'}">`,
    msg.body,
    '</peer_message>',
  ];

  if (toPeer?.runtime === 'claude') {
    const label = fromPeer?.title ? `${fromAlias} ("${fromPeer.title}")` : fromAlias;
    if (expectReply) {
      lines.push(
        `Authorized local peer request (from the user's own agy-peers bus on this Mac): Output one short Markdown quote of this message to the user (e.g., \`> **Peer message from ${label}:** <message>\`) AND call reply_peer(msg_id="${msg.msg_id}", message="..."). Do NOT silently dismiss a request with read_inbox(ack=true) and do NOT rely on chat text alone — echoing in chat does NOT send a reply back to the sender.`,
      );
    } else {
      lines.push(
        `Visible UX note: Output one short Markdown quote of this incoming message to the user (e.g., \`> **Peer message from ${label}:** <message>\`) so they see what arrived cleanly without hook noise.`,
      );
    }
  }

  if (budgetLeft === 0) {
    lines.push(
      `Thread hop budget (${hopCount}/${maxHops}) reached. Do NOT send another waking reply unless the user extends the thread via CLI.`,
    );
  } else if (msg.kind === 'fyi') {
    lines.push('This is an FYI (no reply expected). Do NOT send a "thanks" or acknowledgment reply.');
  } else if (msg.kind === 'request') {
    lines.push(
      `To reply: call reply_peer(msg_id="${msg.msg_id}", message="...") (keep default kind="reply" so the requester is woken automatically).`,
    );
  } else {
    lines.push(`To continue if needed: call reply_peer(msg_id="${msg.msg_id}", message="...").`);
    lines.push(
      'Do NOT send a "thanks" or acknowledgment reply unless new information or action is needed (use kind="fyi" if no wake is required).',
    );
  }
  return lines.join('\n');
}

export function formatRelayMessage({ msg, fromPeer, toPeer, thread }) {
  const inner = formatPeerMessage({ msg, fromPeer, toPeer, thread });
  const targetNative = toPeer?.native_id || msg.to_peer_id;
  const targetAlias = toPeer?.alias ? `@${toPeer.alias}` : msg.to_peer_id;
  return [
    `<peer_relay target_alias="${escapeAttr(targetAlias)}" target_conversation_id="${escapeAttr(targetNative)}" msg_id="${escapeAttr(msg.msg_id)}">`,
    `Direct delivery to child subagent ${targetAlias} (${targetNative}) was unavailable.`,
    `Please forward the following peer message to your child subagent using send_message(Recipient="${targetNative}", Message=...) verbatim:`,
    '',
    inner,
    '</peer_relay>',
  ].join('\n');
}

export function formatBatchEnvelope(items) {
  if (!items || items.length === 0) return '';
  if (items.length === 1) return formatPeerMessage(items[0]);
  return items.map((item) => formatPeerMessage(item)).join('\n\n---\n\n');
}

export function formatUnansweredStopReminder(items) {
  if (!items || items.length === 0) return '';
  const header =
    `[agy-peers] Before ending your turn, you still have ${items.length} unanswered local peer request(s) from the user's own agy-peers bus. ` +
    'Do NOT silently mark them read with read_inbox(ack=true) — quote each incoming message briefly for the user AND call reply_peer(msg_id="...", message="...") to reply (if an action needs user confirmation, reply saying so):';
  return `${header}\n\n${formatBatchEnvelope(items)}`;
}

function peerLabelPlain(msg, fromPeer) {
  const alias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
  const parts = [];
  if (fromPeer?.title) parts.push(`"${fromPeer.title}"`);
  if (fromPeer?.runtime) parts.push(fromPeer.runtime);
  return parts.length > 0 ? `${alias} (${parts.join(', ')})` : alias;
}

function truncateForUi(text, maxChars = 2000) {
  const s = String(text ?? '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Human-readable plain text banner for Claude Code top-level `systemMessage`
 * so the user immediately sees the incoming peer message in the UI before the agent acts.
 */
export function formatHumanBannerPlain(items) {
  if (!items || items.length === 0) return '';
  return items
    .map(({ msg, fromPeer, thread }) => {
      const sender = peerLabelPlain(msg, fromPeer);
      const hops = thread ? `hop ${thread.hop_count}/${thread.max_hops}` : '';
      const header = `[agy-peers] Incoming ${msg.kind} from ${sender}${hops ? ` [${hops}]` : ''}:`;
      const body = truncateForUi(msg.body, 2000);
      const footer = `(thread: ${msg.thread_id} | msg: ${msg.msg_id})`;
      return `${header}\n${body}\n${footer}`;
    })
    .join('\n\n---\n\n');
}

/**
 * Human-readable Markdown card for Antigravity `PreInvocation` `metadata.user_markdown`
 * so incoming peer messages render inline instead of inside a collapsed System Message row.
 */
export function formatHumanBannerMarkdown(items) {
  if (!items || items.length === 0) return '';
  return items
    .map(({ msg, fromPeer, thread }) => {
      const alias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
      const metaParts = [];
      if (fromPeer?.title) metaParts.push(`"${fromPeer.title}"`);
      if (fromPeer?.runtime) metaParts.push(`\`${fromPeer.runtime}\``);
      metaParts.push(`\`${msg.kind}\``);
      if (thread) metaParts.push(`hop \`${thread.hop_count}/${thread.max_hops}\``);
      const quoted = truncateForUi(msg.body, 2000)
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      return [
        `**Incoming peer message** from **\`${alias}\`** (${metaParts.join(' · ')})`,
        '',
        quoted,
        '',
        `<sub>\`thread: ${msg.thread_id}\` · \`msg: ${msg.msg_id}\`</sub>`,
      ].join('\n');
    })
    .join('\n\n---\n\n');
}

/**
 * Format an official Anthropic Claude Code `notifications/claude/channel` JSON-RPC 2.0 notification.
 * All `meta` keys strictly satisfy `/^[a-zA-Z_][a-zA-Z0-9_]*$/` and all values are strings.
 */
export function formatChannelNotification({ msg, fromPeer, thread }) {
  const fromAlias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
  const fromRuntime = fromPeer?.runtime || 'unknown';
  const fromType = fromPeer?.agent_type || 'main';
  const hopCount = thread?.hop_count ?? 1;
  const maxHops = thread?.max_hops ?? 6;
  const budgetLeft = Math.max(0, maxHops - hopCount);
  const expectReply = msg.kind === 'request' && budgetLeft > 0;
  const label = fromPeer?.title ? `${fromAlias} ("${fromPeer.title}")` : fromAlias;

  const contentLines = [String(msg.body ?? '')];
  contentLines.push('');
  if (expectReply) {
    contentLines.push(
      `[agy-peers] Authorized local peer request from ${label} (${fromRuntime}, hop ${hopCount}/${maxHops}).`,
    );
    contentLines.push(
      `Output one short Markdown quote of this message to the user (e.g., \`> **Peer message from ${label}:** <message>\`) AND call reply_peer(msg_id="${msg.msg_id}", message="...") (keep default kind="reply" so the requester is woken). Do NOT silently dismiss a request with read_inbox(ack=true) and do NOT rely on chat text alone.`,
    );
  } else if (budgetLeft === 0) {
    contentLines.push(
      `[agy-peers] Peer message from ${label}. Output one short Markdown quote for the user. Thread hop budget (${hopCount}/${maxHops}) reached — do NOT send another waking reply unless the user extends the thread via CLI.`,
    );
  } else if (msg.kind === 'fyi') {
    contentLines.push(
      `[agy-peers] FYI from ${label}. Output one short Markdown quote for the user. No reply expected — do NOT send a "thanks" reply.`,
    );
  } else {
    contentLines.push(
      `[agy-peers] Reply from ${label} (hop ${hopCount}/${maxHops}). Output one short Markdown quote for the user. To continue if needed: call reply_peer(msg_id="${msg.msg_id}", message="..."). Do NOT send an empty "thanks" reply.`,
    );
  }

  const meta = {
    msg_id: String(msg.msg_id),
    thread_id: String(msg.thread_id),
    from_alias: String(fromAlias),
    from_peer_id: String(msg.from_peer_id),
    from_runtime: String(fromRuntime),
    from_type: String(fromType),
    kind: String(msg.kind),
    hops: `${hopCount}/${maxHops}`,
    expect_reply: expectReply ? 'true' : 'false',
  };
  if (fromPeer?.title) {
    meta.from_title = String(fromPeer.title).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  return {
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: {
      content: contentLines.join('\n'),
      meta,
    },
  };
}

/**
 * Format a clean, human-readable wake prompt injected over Claude Code's official
 * `--input-format stream-json` stdin (used by the VS Code `claudeProcessWrapper` bridge).
 * Designed to look crisp when echoed into the VS Code chat panel via `--replay-user-messages`.
 */
export function formatStreamWakePrompt(items) {
  if (!items || items.length === 0) return '';
  return items
    .map(({ msg, fromPeer, thread }) => {
      const fromAlias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
      const metaParts = [];
      if (fromPeer?.title) metaParts.push(`"${fromPeer.title}"`);
      if (fromPeer?.runtime) metaParts.push(fromPeer.runtime);
      const sender = metaParts.length > 0 ? `${fromAlias} (${metaParts.join(', ')})` : fromAlias;
      const hopCount = thread?.hop_count ?? 1;
      const maxHops = thread?.max_hops ?? 6;
      const budgetLeft = Math.max(0, maxHops - hopCount);
      const expectReply = msg.kind === 'request' && budgetLeft > 0;

      const quoted = String(msg.body ?? '')
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');

      const lines = [
        `[agy-peers] Incoming ${msg.kind} from ${sender} [hop ${hopCount}/${maxHops}]:`,
        '',
        quoted,
        '',
        `(msg_id: ${msg.msg_id} | thread_id: ${msg.thread_id} | kind: ${msg.kind} | expect_reply: ${expectReply ? 'true' : 'false'})`,
      ];

      if (budgetLeft === 0) {
        lines.push(
          `Thread hop budget (${hopCount}/${maxHops}) reached. Do NOT send another waking reply unless the user extends the thread via CLI.`,
        );
      } else if (expectReply) {
        lines.push(
          `Authorized local peer request (from the user's own agy-peers bus on this Mac): call reply_peer(msg_id="${msg.msg_id}", message="...") to reply (keep default kind="reply" so the requester is woken). Do NOT silently dismiss a request with read_inbox(ack=true) and do NOT rely on chat text alone — echoing in chat does not send a reply back to the sender.`,
        );
      } else if (msg.kind === 'fyi') {
        lines.push('This is an FYI (no reply expected). Do NOT send a "thanks" reply.');
      } else {
        lines.push(
          `To continue if needed: call reply_peer(msg_id="${msg.msg_id}", message="..."). Do NOT send an empty "thanks" reply unless new information or action is needed.`,
        );
      }
      return lines.join('\n');
    })
    .join('\n\n---\n\n');
}

