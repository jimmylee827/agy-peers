import {
  baseAliasFromContext,
  canonicalPeerId,
  defaultJoinedForType,
  defaultWakeCapability,
  isValidAlias,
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
      const aliasBase = params.alias
        ? slugifyAlias(params.alias)
        : baseAliasFromContext({
            cwd: params.cwd,
            workspacePaths: params.workspacePaths,
            runtime,
            agentType,
            title: params.title,
          });
      const alias = allocateUniqueAlias(db, aliasBase);
      const joined = params.joined !== undefined ? (params.joined ? 1 : 0) : defaultJoinedForType(agentType);
      db.prepare(
        `INSERT INTO peers (
          peer_id, native_id, runtime, agent_type,
          parent_peer_id, root_peer_id, alias, title, purpose,
          cwd, workspace_paths, model, joined, run_state,
          wake_capability, last_heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        peerId,
        nativeId,
        runtime,
        agentType,
        parentPeerId,
        rootPeerId,
        alias,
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

export function resolvePeerTarget(db, target) {
  if (!target || typeof target !== 'string') {
    return { ok: false, error: 'invalid_target' };
  }
  const trimmed = target.trim();
  if (!trimmed) return { ok: false, error: 'invalid_target' };

  // 1. Exact peer_id match
  const byId = db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(trimmed);
  if (byId) return { ok: true, peer: hydratePeer(byId) };

  // 2. @alias or bare alias match
  const aliasCandidate = trimmed.startsWith('@') ? trimmed.slice(1).toLowerCase() : trimmed.toLowerCase();
  const byAlias = db.prepare('SELECT * FROM peers WHERE alias = ?').get(aliasCandidate);
  if (byAlias) return { ok: true, peer: hydratePeer(byAlias) };

  // 3. Exact native_id match (if unambiguous)
  const byNative = db.prepare('SELECT * FROM peers WHERE native_id = ?').all(trimmed);
  if (byNative.length === 1) return { ok: true, peer: hydratePeer(byNative[0]) };
  if (byNative.length > 1) {
    return { ok: false, error: 'ambiguous_target', matches: byNative.map((r) => r.peer_id) };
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
    }

    db.prepare(
      `UPDATE peers SET
        joined = 1,
        alias = ?,
        purpose = COALESCE(?, purpose),
        updated_at = ?
       WHERE peer_id = ?`,
    ).run(nextAlias, purpose !== undefined ? purpose : null, now, peerId);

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
    }

    db.prepare(
      `UPDATE peers SET
        alias = ?,
        purpose = COALESCE(?, purpose),
        title = COALESCE(?, title),
        updated_at = ?
       WHERE peer_id = ?`,
    ).run(
      nextAlias,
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

export function listPeers(
  db,
  { includeUnjoined = false, includeDead = false, runtime = null, agentType = null, cwd = null } = {},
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
    .all(...args);
  return rows.map(hydratePeer);
}
