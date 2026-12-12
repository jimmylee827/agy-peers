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

export function formatPeerMessage({ msg, fromPeer, thread }) {
  const fromAlias = fromPeer?.alias ? `@${fromPeer.alias}` : msg.from_peer_id;
  const fromType = fromPeer?.agent_type || 'main';
  const hopCount = thread?.hop_count ?? 1;
  const maxHops = thread?.max_hops ?? 6;
  const budgetLeft = Math.max(0, maxHops - hopCount);
  const expectReply = msg.kind === 'request' && budgetLeft > 0;

  const lines = [
    '<peer_message',
    `  msg_id="${escapeAttr(msg.msg_id)}"`,
    `  thread_id="${escapeAttr(msg.thread_id)}"`,
    `  from="${escapeAttr(fromAlias)}"`,
    `  from_id="${escapeAttr(msg.from_peer_id)}"`,
    `  from_type="${escapeAttr(fromType)}"`,
    `  kind="${escapeAttr(msg.kind)}"`,
    `  hops="${hopCount}/${maxHops}"`,
    `  expect_reply="${expectReply ? 'true' : 'false'}">`,
    msg.body,
    '</peer_message>',
  ];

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
