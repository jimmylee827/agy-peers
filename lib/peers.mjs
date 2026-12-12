import {
  baseAliasFromContext,
  canonicalPeerId,
  defaultJoinedForType,
  defaultWakeCapability,
  isValidAlias,
  projectNameFromCwd,
  slugifyAlias,
} from './classify.mjs';
import { withImmediateTransaction } from './db.mjs';

export function formatTimeAgo(ts, now = Date.now()) {
  if (!ts || !Number.isFinite(Number(ts))) return 'unknown';
  const diffSec = Math.max(0, Math.floor((now - Number(ts)) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function hydratePeer(row) {
  if (!row) return null;
  let workspacePaths = [];
  if (row.workspace_paths) {
    try {
      const parsed = JSON.parse(row.workspace_paths);
      if (Array.isArray(parsed)) workspacePaths = parsed;
    } catch {
      workspacePaths = [];
    }
  }
  return {
    ...row,
    joined: Boolean(row.joined),
    alias_custom: Boolean(row.alias_custom),
    project: projectNameFromCwd(row.cwd, workspacePaths),
    workspace_paths: workspacePaths,
  };
}

function allocateUniqueAlias(db, preferredBase) {
  const base = slugifyAlias(preferredBase);
  const exists = db.prepare('SELECT 1 FROM peers WHERE alias = ?');
  if (!exists.get(base)) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = slugifyAlias(`${base}-${i}`);
    if (!exists.get(candidate)) return candidate;
  }
  return slugifyAlias(`${base}-${Date.now().toString(36).slice(-4)}`);
}

export function registerOrTouchPeer(db, params) {
  const now = params.now ?? Date.now();
  const runtime = params.runtime || 'agy-app';
  const nativeId = params.nativeId;
  if (!nativeId) {
    throw new Error('registerOrTouchPeer requires nativeId');
  }
  const peerId = params.peerId || canonicalPeerId(runtime, nativeId);
  const agentType = params.agentType || 'main';
  const parentPeerId = params.parentPeerId ?? null;
  const rootPeerId = params.rootPeerId ?? null;
  const runState = params.runState || 'running';
  const wakeCapability = params.wakeCapability || defaultWakeCapability(runtime, agentType);
  const workspacePathsJson = JSON.stringify(
    Array.isArray(params.workspacePaths) ? params.workspacePaths : [],
  );

  return withImmediateTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId);
    if (!existing) {
      const explicitAlias = Boolean(params.alias && String(params.alias).trim() !== '');
      const aliasBase = explicitAlias
        ? slugifyAlias(params.alias)
        : baseAliasFromContext({
            cwd: params.cwd,
            workspacePaths: params.workspacePaths,
            runtime,
            agentType,
            title: params.title,
            nativeId,
          });
      const alias = allocateUniqueAlias(db, aliasBase);
      const joined = params.joined !== undefined ? (params.joined ? 1 : 0) : defaultJoinedForType(agentType);
      db.prepare(
        `INSERT INTO peers (
          peer_id, native_id, runtime, agent_type,
          parent_peer_id, root_peer_id, alias, alias_custom, title, purpose,
          cwd, workspace_paths, model, joined, run_state,
          wake_capability, last_heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        peerId,
        nativeId,
        runtime,
        agentType,
        parentPeerId,
        rootPeerId,
        alias,
        explicitAlias ? 1 : 0,
        params.title ?? params.fallbackTitle ?? null,
        params.purpose ?? null,
        params.cwd ?? null,
        workspacePathsJson,
        params.model ?? null,
        joined,
        runState,
        wakeCapability,
        now,
        now,
        now,
      );
      return hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
    }

    // Preserve existing alias, purpose, and joined flag!
    // Only upgrade agent_type to side_question if newly discovered (safety-first: also force joined=0 if never explicitly joined).
    let nextAgentType = existing.agent_type;
    let nextJoined = existing.joined;
    if (agentType === 'side_question' && existing.agent_type !== 'side_question') {
      nextAgentType = 'side_question';
      nextJoined = 0;
    } else if (existing.agent_type === 'main' && agentType === 'subagent') {
      nextAgentType = 'subagent';
    }

    db.prepare(
      `UPDATE peers SET
        agent_type = ?,
        parent_peer_id = COALESCE(?, parent_peer_id),
        root_peer_id = COALESCE(?, root_peer_id),
        title = COALESCE(?, title, ?),
        cwd = COALESCE(?, cwd),
        workspace_paths = CASE WHEN ? != '[]' THEN ? ELSE workspace_paths END,
        model = COALESCE(?, model),
        joined = ?,
        run_state = ?,
        wake_capability = COALESCE(?, wake_capability),
        last_heartbeat_at = ?,
        updated_at = ?
       WHERE peer_id = ?`,
    ).run(
      nextAgentType,
      parentPeerId,
      rootPeerId,
      params.title ?? null,
      params.fallbackTitle ?? null,
      params.cwd ?? null,
      workspacePathsJson,
      workspacePathsJson,
      params.model ?? null,
      nextJoined,
      runState,
      params.wakeCapability ?? null,
      now,
      now,
      peerId,
    );

    return hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
  });
}

export function getPeer(db, peerId) {
  return hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
}

function formatCandidate(p, now) {
  return {
    peer_id: p.peer_id,
    alias: `@${p.alias}`,
    title: p.title,
    purpose: p.purpose,
    runtime: p.runtime,
    agent_type: p.agent_type,
    run_state: p.run_state,
    project: p.project,
    cwd: p.cwd,
    last_heartbeat_at: p.last_heartbeat_at,
    last_active_ago: formatTimeAgo(p.last_heartbeat_at, now),
  };
}

function findLivePeersInProject(db, projectSlug) {
  const rows = db
    .prepare(
      `SELECT * FROM peers
       WHERE joined = 1 AND run_state != 'dead'
       ORDER BY CASE run_state WHEN 'running' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END, last_heartbeat_at DESC`,
    )
    .all()
    .map(hydratePeer);
  return rows.filter((p) => p.project && p.project === projectSlug);
}

export function resolvePeerTarget(db, target, { allowAmbiguousLegacyAlias = false, now = Date.now() } = {}) {
  if (!target || typeof target !== 'string') {
    return { ok: false, error: 'invalid_target' };
  }
  const trimmed = target.trim();
  if (!trimmed) return { ok: false, error: 'invalid_target' };

  // 1. Exact peer_id match (always unambiguous)
  const byId = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(trimmed);
  if (byId) return { ok: true, peer: hydratePeer(byId) };

  // 2. @alias or bare alias match
  const aliasCandidate = trimmed.startsWith('@') ? trimmed.slice(1).toLowerCase() : trimmed.toLowerCase();
  const byAliasRaw = db.prepare('SELECT * FROM peers WHERE alias = ?').get(aliasCandidate);
  if (byAliasRaw) {
    const byAlias = hydratePeer(byAliasRaw);
    // Mechanical ambiguity guard: if a legacy auto-assigned alias squats on a bare project
    // name (alias_custom = 0 && alias === project) and multiple live joined peers share that
    // project, refuse to silently pick the oldest conversation!
    if (
      !allowAmbiguousLegacyAlias &&
      !byAlias.alias_custom &&
      byAlias.project &&
      byAlias.alias === byAlias.project
    ) {
      const siblings = findLivePeersInProject(db, byAlias.project);
      if (siblings.length > 1) {
        return {
          ok: false,
          error: 'ambiguous_target',
          target: trimmed,
          project: byAlias.project,
          candidates: siblings.map((p) => formatCandidate(p, now)),
          hint: `Multiple conversations (${siblings.length}) exist in project "${byAlias.project}". Do NOT guess — match the user's stated topic/title or ask the user using your interactive picker tool (AskUserQuestion in Claude Code, ask_question in Antigravity, up to 4 most-recent candidates formatted as '@alias — "<title>" (<runtime>, <run_state>, <last_active_ago>)'; numbered list if headless), then target the chosen peer_id or unique @alias.`,
        };
      }
    }
    return { ok: true, peer: byAlias };
  }

  // 3. Exact native_id match (if unambiguous)
  const byNative = db.prepare('SELECT * FROM peers WHERE native_id = ?').all(trimmed);
  if (byNative.length === 1) return { ok: true, peer: hydratePeer(byNative[0]) };
  if (byNative.length > 1) {
    return {
      ok: false,
      error: 'ambiguous_target',
      target: trimmed,
      candidates: byNative.map((r) => formatCandidate(hydratePeer(r), now)),
    };
  }

  // 4. Project / workspace folder name match (e.g. "my-app" or "@my-app")
  const projectSlug = slugifyAlias(aliasCandidate);
  const projectMatches = findLivePeersInProject(db, projectSlug);
  if (projectMatches.length === 1) {
    return { ok: true, peer: projectMatches[0] };
  }
  if (projectMatches.length > 1) {
    return {
      ok: false,
      error: 'ambiguous_target',
      target: trimmed,
      project: projectSlug,
      candidates: projectMatches.map((p) => formatCandidate(p, now)),
      hint: `Multiple conversations (${projectMatches.length}) exist in project "${projectSlug}". Do NOT guess — match the user's stated topic/title or ask the user using your interactive picker tool (AskUserQuestion in Claude Code, ask_question in Antigravity, up to 4 most-recent candidates formatted as '@alias — "<title>" (<runtime>, <run_state>, <last_active_ago>)'; numbered list if headless), then target the chosen peer_id or unique @alias.`,
    };
  }

  return { ok: false, error: 'peer_not_found', target: trimmed };
}

export function joinBus(db, peerId, { alias, purpose, now = Date.now() } = {}) {
  return withImmediateTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId);
    if (!existing) {
      return { ok: false, error: 'peer_not_found', peer_id: peerId };
    }
    let nextAlias = existing.alias;
    let nextAliasCustom = existing.alias_custom || 0;
    if (alias !== undefined && alias !== null && String(alias).trim() !== '') {
      const normalized = slugifyAlias(alias);
      if (!isValidAlias(normalized)) {
        return { ok: false, error: 'invalid_alias', alias };
      }
      const conflict = db
        .prepare('SELECT peer_id FROM peers WHERE alias = ? AND peer_id != ?')
        .get(normalized, peerId);
      if (conflict) {
        return { ok: false, error: 'alias_taken', alias: normalized, owner: conflict.peer_id };
      }
      nextAlias = normalized;
      nextAliasCustom = 1;
    }

    db.prepare(
      `UPDATE peers SET
        joined = 1,
        alias = ?,
        alias_custom = ?,
        purpose = COALESCE(?, purpose),
        updated_at = ?
       WHERE peer_id = ?`,
    ).run(nextAlias, nextAliasCustom, purpose !== undefined ? purpose : null, now, peerId);

    const peer = hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
    return { ok: true, peer };
  });
}

export function leaveBus(db, peerId, { now = Date.now() } = {}) {
  return withImmediateTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId);
    if (!existing) {
      return { ok: false, error: 'peer_not_found', peer_id: peerId };
    }
    db.prepare('UPDATE peers SET joined = 0, updated_at = ? WHERE peer_id = ?').run(now, peerId);
    const peer = hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
    return { ok: true, peer };
  });
}

export function updatePeerProfile(db, peerId, { alias, purpose, title, now = Date.now() } = {}) {
  return withImmediateTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId);
    if (!existing) {
      return { ok: false, error: 'peer_not_found', peer_id: peerId };
    }
    let nextAlias = existing.alias;
    let nextAliasCustom = existing.alias_custom || 0;
    if (alias !== undefined && alias !== null && String(alias).trim() !== '') {
      const normalized = slugifyAlias(alias);
      if (!isValidAlias(normalized)) {
        return { ok: false, error: 'invalid_alias', alias };
      }
      const conflict = db
        .prepare('SELECT peer_id FROM peers WHERE alias = ? AND peer_id != ?')
        .get(normalized, peerId);
      if (conflict) {
        return { ok: false, error: 'alias_taken', alias: normalized, owner: conflict.peer_id };
      }
      nextAlias = normalized;
      nextAliasCustom = 1;
    }

    db.prepare(
      `UPDATE peers SET
        alias = ?,
        alias_custom = ?,
        purpose = COALESCE(?, purpose),
        title = COALESCE(?, title),
        updated_at = ?
       WHERE peer_id = ?`,
    ).run(
      nextAlias,
      nextAliasCustom,
      purpose !== undefined ? purpose : null,
      title !== undefined ? title : null,
      now,
      peerId,
    );
    const peer = hydratePeer(db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId));
    return { ok: true, peer };
  });
}

export function markPeerRunState(db, peerId, runState, now = Date.now()) {
  return withImmediateTransaction(db, () => {
    const res = db
      .prepare('UPDATE peers SET run_state = ?, updated_at = ? WHERE peer_id = ?')
      .run(runState, now, peerId);
    return res.changes > 0;
  });
}

export function setPeerWakeCapability(
  db,
  peerId,
  wakeCapability,
  { expectedCurrent = null, now = Date.now() } = {},
) {
  return withImmediateTransaction(db, () => {
    const res = expectedCurrent
      ? db
          .prepare(
            'UPDATE peers SET wake_capability = ?, updated_at = ? WHERE peer_id = ? AND wake_capability = ?',
          )
          .run(wakeCapability, now, peerId, expectedCurrent)
      : db
          .prepare('UPDATE peers SET wake_capability = ?, updated_at = ? WHERE peer_id = ?')
          .run(wakeCapability, now, peerId);
    return res.changes > 0;
  });
}

const CHANNEL_BINDING_TTL_MS = 24 * 60 * 60 * 1000;

export function upsertChannelBinding(db, { hostPid, peerId, cwd = null, now = Date.now() }) {
  if (!Number.isInteger(hostPid) || hostPid <= 1 || !peerId) return false;
  return withImmediateTransaction(db, () => {
    db.prepare(
      `INSERT INTO channel_bindings (host_pid, peer_id, cwd, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(host_pid) DO UPDATE SET
         peer_id = excluded.peer_id,
         cwd = COALESCE(excluded.cwd, channel_bindings.cwd),
         updated_at = excluded.updated_at`,
    ).run(hostPid, peerId, cwd ?? null, now);
    db.prepare('DELETE FROM channel_bindings WHERE updated_at < ?').run(now - CHANNEL_BINDING_TTL_MS);
    return true;
  });
}

export function lookupChannelBinding(db, hostPid) {
  if (!Number.isInteger(hostPid) || hostPid <= 1) return null;
  return db.prepare('SELECT * FROM channel_bindings WHERE host_pid = ?').get(hostPid) || null;
}

export function deleteChannelBinding(db, { hostPid = null, peerId = null } = {}) {
  return withImmediateTransaction(db, () => {
    let changes = 0;
    if (Number.isInteger(hostPid) && hostPid > 1) {
      changes += db.prepare('DELETE FROM channel_bindings WHERE host_pid = ?').run(hostPid).changes;
    }
    if (peerId) {
      changes += db.prepare('DELETE FROM channel_bindings WHERE peer_id = ?').run(peerId).changes;
    }
    return changes;
  });
}

export function reapDeadChannelBindings(db, { isPidAlive = null, now = Date.now() } = {}) {
  const checkAlive =
    isPidAlive ||
    ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code !== 'ESRCH';
      }
    });

  const rows = db.prepare('SELECT host_pid, peer_id FROM channel_bindings').all();
  const reaped = [];
  for (const row of rows) {
    if (!checkAlive(row.host_pid)) {
      withImmediateTransaction(db, () => {
        db.prepare('DELETE FROM channel_bindings WHERE host_pid = ?').run(row.host_pid);
        const remaining = db
          .prepare('SELECT 1 FROM channel_bindings WHERE peer_id = ? LIMIT 1')
          .get(row.peer_id);
        if (!remaining) {
          db.prepare(
            "UPDATE peers SET wake_capability = 'hook_only', updated_at = ? WHERE peer_id = ? AND wake_capability = 'claude_channel'",
          ).run(now, row.peer_id);
        }
      });
      reaped.push(row);
    }
  }
  return reaped;
}

export function listPeers(
  db,
  { includeUnjoined = false, includeDead = false, runtime = null, agentType = null, cwd = null, project = null } = {},
) {
  const clauses = [];
  const args = [];
  if (!includeUnjoined) {
    clauses.push('joined = 1');
  }
  if (!includeDead) {
    clauses.push("run_state != 'dead'");
  }
  if (runtime) {
    clauses.push('runtime = ?');
    args.push(runtime);
  }
  if (agentType) {
    clauses.push('agent_type = ?');
    args.push(agentType);
  }
  if (cwd) {
    clauses.push('cwd = ?');
    args.push(cwd);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT * FROM peers ${where}
       ORDER BY CASE run_state WHEN 'running' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END, last_heartbeat_at DESC`,
    )
    .all(...args)
    .map(hydratePeer);

  const projectSlug = project ? slugifyAlias(project) : null;
  const filtered = projectSlug ? rows.filter((p) => p.project === projectSlug) : rows;

  // Compute per-project peer multiplicity so callers immediately spot multi-conversation projects
  const counts = new Map();
  for (const p of filtered) {
    if (p.project) counts.set(p.project, (counts.get(p.project) || 0) + 1);
  }
  return filtered.map((p) => ({
    ...p,
    same_project_count: p.project ? counts.get(p.project) || 1 : 1,
  }));
}
