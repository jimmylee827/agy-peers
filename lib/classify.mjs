import fs from 'node:fs';
import path from 'node:path';

export function canonicalPeerId(runtime, nativeId) {
  if (!runtime || !nativeId) {
    throw new Error('canonicalPeerId requires runtime and nativeId');
  }
  return `${runtime}:${nativeId}`;
}

export function parsePeerId(peerId) {
  if (typeof peerId !== 'string') return null;
  const idx = peerId.indexOf(':');
  if (idx <= 0) return null;
  return {
    runtime: peerId.slice(0, idx),
    nativeId: peerId.slice(idx + 1),
  };
}

export function detectRuntime({ transcriptPath = '', artifactDirectoryPath = '', hookSource = '', runtimeHint = '' } = {}) {
  if (runtimeHint === 'agy-app' || runtimeHint === 'agy-cli' || runtimeHint === 'claude') {
    return runtimeHint;
  }
  if (hookSource === 'claude') return 'claude';
  const combined = `${transcriptPath}\n${artifactDirectoryPath}`;
  if (combined.includes('/.gemini/antigravity-cli/') || combined.includes('\\antigravity-cli\\')) {
    return 'agy-cli';
  }
  if (combined.includes('/.claude/projects/') || combined.includes('\\.claude\\projects\\')) {
    return 'claude';
  }
  return 'agy-app';
}

export function readTranscriptHead(transcriptPath, maxBytes = 8192) {
  if (!transcriptPath) return '';
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function parseFirstStepIndex(transcriptHead) {
  if (!transcriptHead || typeof transcriptHead !== 'string') return null;
  const nl = transcriptHead.indexOf('\n');
  const firstLine = (nl === -1 ? transcriptHead : transcriptHead.slice(0, nl)).trim();
  if (!firstLine) return null;
  try {
    const parsed = JSON.parse(firstLine);
    if (parsed && typeof parsed.step_index === 'number') {
      return parsed.step_index;
    }
  } catch {
    // Fallback regex in case line 1 exceeded maxBytes and was truncated mid-JSON
    const m = firstLine.match(/"step_index"\s*:\s*(\d+)/);
    if (m) return Number(m[1]);
  }
  return null;
}

export function detectAgentType({
  conversationId = '',
  parentConversationId = '',
  rootConversationId = '',
  subagentSpec = null,
  transcriptHead = '',
  runtime = 'agy-app',
  explicitType = '',
  isSideQuestion = false,
} = {}) {
  if (explicitType === 'main' || explicitType === 'subagent' || explicitType === 'side_question') {
    return explicitType;
  }
  if (runtime === 'claude') {
    return 'main';
  }

  // 1. Detect /btw Side Question FIRST — safest invariant so /btw NEVER slips through as main/subagent.
  // Authoritative LS signal: ConversationService/GetConversation returned CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION.
  if (isSideQuestion) {
    return 'side_question';
  }

  // Zero-network local signal (live-verified on Antigravity App): /btw tabs fork from the parent's
  // trajectory step index, so line 1 of transcript.jsonl / transcript_full.jsonl has step_index > 0,
  // whereas top-level main conversations and subagents always start at step_index: 0.
  const firstStepIndex = parseFirstStepIndex(transcriptHead);
  if (firstStepIndex !== null && firstStepIndex > 0) {
    return 'side_question';
  }

  const head = String(transcriptHead || '');
  if (
    head.includes('<side_question>') ||
    head.includes('</side_question>') ||
    head.includes('CONTENT_KIND_SIDE_QUESTION') ||
    head.includes('CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION') ||
    head.includes('"side_question"') ||
    head.includes('"sideQuestion"')
  ) {
    return 'side_question';
  }

  // 2. Explicit subagentSpec from agentapi get-conversation-metadata
  if (subagentSpec && typeof subagentSpec === 'object') {
    return 'subagent';
  }

  // 3. Transcript <subagent_reminder> marker (observed verbatim in Probe 0.1c)
  if (head.includes('<subagent_reminder>')) {
    return 'subagent';
  }

  // 4. Parent / root hierarchy check
  if (parentConversationId && parentConversationId !== conversationId) {
    return 'subagent';
  }
  if (rootConversationId && conversationId && rootConversationId !== conversationId) {
    return 'subagent';
  }

  return 'main';
}

export function defaultWakeCapability(runtime, agentType = 'main') {
  if (runtime === 'agy-app') {
    // Verified in Probe 0.1a/0.1c: agentapi wakes main and subagents directly.
    // Parent Relay remains an automatic fallback in delivery.mjs for subagents.
    return 'agentapi';
  }
  if (runtime === 'agy-cli') {
    return 'cli_resume';
  }
  return 'hook_only';
}

export function defaultJoinedForType(agentType) {
  return agentType === 'side_question' ? 0 : 1;
}

export function slugifyAlias(input) {
  const raw = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '');
  const trimmed = raw.slice(0, 48);
  return trimmed || 'peer';
}

export function projectNameFromCwd(cwd = '', workspacePaths = []) {
  const ws = (Array.isArray(workspacePaths) && workspacePaths[0]) || cwd || '';
  if (!ws) return null;
  const base = path.basename(ws);
  return base ? slugifyAlias(base) : null;
}

export function shortNativeSuffix(nativeId = '') {
  const cleaned = String(nativeId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return cleaned.slice(0, 4) || '';
}

export function baseAliasFromContext({
  cwd = '',
  workspacePaths = [],
  runtime = 'agy-app',
  agentType = 'main',
  title = '',
  nativeId = '',
} = {}) {
  const ws = (Array.isArray(workspacePaths) && workspacePaths[0]) || cwd || '';
  const folder = ws ? path.basename(ws) : (title || 'agent');
  const base = slugifyAlias(folder);
  const suffixes = [];
  if (runtime === 'agy-cli') suffixes.push('cli');
  else if (runtime === 'claude') suffixes.push('cc');
  if (agentType === 'subagent') suffixes.push('sub');
  else if (agentType === 'side_question') suffixes.push('btw');
  const shortId = shortNativeSuffix(nativeId);
  if (shortId) suffixes.push(shortId);
  return slugifyAlias([base, ...suffixes].join('-'));
}

export function isValidAlias(alias) {
  return typeof alias === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(alias);
}

export function summarizeTitle(text, maxLen = 80) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function isSyntheticClaudePrompt(text) {
  if (!text || typeof text !== 'string') return true;
  const t = text.trim();
  return (
    t.startsWith('<task-notification>') ||
    t.startsWith('<system-reminder>') ||
    t.startsWith('<local-command-') ||
    t.startsWith('<command-name>') ||
    t.startsWith('<command-message>') ||
    t.startsWith('<peer_message') ||
    t.startsWith('[agy-peers]') ||
    t.startsWith('This session is being continued from a previous conversation') ||
    /^[0-9a-f]{12,}\s+call_/i.test(t) ||
    t.includes('/private/tmp/claude-')
  );
}

export function claudeTranscriptPathForSession(cwd, sessionId, homeDir = '') {
  if (!cwd || !sessionId) return null;
  const baseHome = homeDir || process.env.HOME || '';
  if (!baseHome) return null;
  let canon = cwd;
  try {
    canon = fs.realpathSync(cwd);
  } catch {
    canon = path.resolve(cwd);
  }
  const encoded = canon.replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(baseHome, '.claude', 'projects', encoded, `${sessionId}.jsonl`);
}

export function extractClaudeTranscriptTitle(transcriptPath, maxBytes = 32768) {
  const head = readTranscriptHead(transcriptPath, maxBytes);
  if (!head) return null;
  const lines = head.split('\n');
  let firstUserText = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj?.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      return summarizeTitle(obj.customTitle);
    }
    if (obj?.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
      return summarizeTitle(obj.summary);
    }
    if (!firstUserText && !obj?.isMeta && (obj?.type === 'user' || obj?.message?.role === 'user')) {
      const content = obj?.message?.content ?? obj?.content;
      let candidate = null;
      if (typeof content === 'string') {
        candidate = content;
      } else if (Array.isArray(content)) {
        const textPart = content.find(
          (c) => c?.type === 'text' && typeof c.text === 'string' && !isSyntheticClaudePrompt(c.text),
        );
        if (textPart) candidate = textPart.text;
      }
      if (candidate && !isSyntheticClaudePrompt(candidate)) {
        firstUserText = summarizeTitle(candidate);
      }
    }
  }
  return firstUserText;
}

