import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveBinaries } from '../config.mjs';

const execFileAsync = promisify(execFile);

export function mapRunState(protoRunState) {
  if (protoRunState === 'RUN_STATE_RUNNING' || protoRunState === 'RUN_STATE_CANCELLING') {
    return 'running';
  }
  if (protoRunState === 'RUN_STATE_IDLE') {
    return 'idle';
  }
  return null;
}

export async function getConversation(
  conversationId,
  {
    lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
    fetchImpl = fetch,
    timeoutMs = 5_000,
  } = {},
) {
  if (!lsAddress || !csrfToken) {
    return { ok: false, skipped: true, reason: 'missing_ls_env' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // keep raw
    }
    if (res.status === 404 || json?.code === 'not_found') {
      const msg = String(json?.message || text || '');
      // Live-verified: Antigravity App /btw Side Question trajectories return HTTP 404
      // with `CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION: trajectory is not a conversation` even
      // though the trajectory exists and is alive.
      if (msg.includes('CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION')) {
        return {
          ok: true,
          found: true,
          isSideQuestion: true,
          status: res.status,
          id: conversationId,
          runState: null,
          title: null,
          parentConversationId: null,
          rootConversationId: conversationId,
          archived: false,
          raw: json,
        };
      }
      return { ok: true, found: false, isSideQuestion: false, status: res.status };
    }
    if (!res.ok) {
      return { ok: false, found: null, status: res.status, error: json?.message || text };
    }
    return {
      ok: true,
      found: true,
      status: res.status,
      id: json?.id || conversationId,
      runState: mapRunState(json?.state?.runState),
      title: json?.annotations?.title || json?.state?.summary || null,
      parentConversationId: json?.metadata?.parentConversationId || null,
      rootConversationId: json?.metadata?.rootConversationId || null,
      archived: Boolean(json?.annotations?.archived),
      raw: json,
    };
  } catch (err) {
    return { ok: false, found: null, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function getConversationMetadata(
  conversationId,
  { agentapiBin = resolveBinaries().agentapiApp, env = process.env, timeoutMs = 10_000 } = {},
) {
  if (!agentapiBin) {
    return { ok: false, error: 'agentapi_not_found' };
  }
  try {
    const { stdout } = await execFileAsync(agentapiBin, ['get-conversation-metadata', conversationId], {
      env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    if (parsed?.error) {
      const notFound = String(parsed.error).toLowerCase().includes('not_found');
      return { ok: false, found: notFound ? false : null, error: parsed.error };
    }
    const md = parsed?.response?.conversationMetadata?.metadata || null;
    return { ok: true, found: Boolean(md), metadata: md };
  } catch (err) {
    const out = err?.stdout?.toString?.('utf8') || '';
    const notFound = out.toLowerCase().includes('not_found');
    return { ok: false, found: notFound ? false : null, error: out || err?.message || String(err) };
  }
}

/**
 * Deliver a message to an Antigravity App conversation via official `agentapi send-message`.
 * NEVER uses `--as-user` — always delivers in agent-message mode so peer wakes are distinct
 * from human prompts (verified in Milestone 0 Probe 0.1a/0.1b/0.1c).
 */
export async function deliverAgentApi({
  nativeId,
  title = '[agy-peers] Peer message',
  envelope,
  agentapiBin = resolveBinaries().agentapiApp,
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  fetchImpl = fetch,
  verifyExists = true,
  env = process.env,
  timeoutMs = 20_000,
}) {
  if (!agentapiBin) {
    return { ok: false, permanent: false, error: 'agentapi_binary_not_found' };
  }

  // Probe 0.1e finding: agentapi send-message exits 0 even for non-existent/CLI IDs.
  // Verify existence against ConversationService whenever LS env is available.
  if (verifyExists && lsAddress && csrfToken) {
    const conv = await getConversation(nativeId, { lsAddress, csrfToken, fetchImpl });
    if (conv.ok && conv.found === false) {
      return { ok: false, permanent: true, error: 'conversation_not_found_on_app_ls' };
    }
  }

  const args = ['send-message', `--title=${title}`, nativeId, envelope];
  try {
    const { stdout, stderr } = await execFileAsync(agentapiBin, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      // tolerate non-JSON success if exit 0
    }
    if (parsed?.error) {
      const lower = String(parsed.error).toLowerCase();
      const permanent = lower.includes('not_found') || lower.includes('invalid') || lower.includes('permission');
      return { ok: false, permanent, error: parsed.error };
    }
    return { ok: true, mode: 'delivered_agentapi', stdout, stderr };
  } catch (err) {
    const out = err?.stdout?.toString?.('utf8') || '';
    const errText = err?.stderr?.toString?.('utf8') || err?.message || String(err);
    const combined = `${out} ${errText}`.trim();
    const lower = combined.toLowerCase();
    const permanent = lower.includes('not_found') || lower.includes('permission denied');
    return { ok: false, permanent, error: combined || 'agentapi_failed' };
  }
}
