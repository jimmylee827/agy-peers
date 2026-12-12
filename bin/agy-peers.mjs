#!/usr/bin/env node
import process from 'node:process';
import { initSecurityFiles } from '../lib/auth.mjs';
import {
  cancelMessage,
  getPauseState,
  getThreadStatus,
  listThreads,
  pauseBus,
  readInbox,
  replyMessage,
  resumeBus,
  sendMessage,
} from '../lib/bus.mjs';
import { canonicalPeerId, detectRuntime } from '../lib/classify.mjs';
import { openDb } from '../lib/db.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import { formatTimeAgo, joinBus, leaveBus, listPeers, registerOrTouchPeer, resolvePeerTarget } from '../lib/peers.mjs';
import { disableVsCodeWake, enableVsCodeWake, getVsCodeWakeStatus } from '../lib/vscode-wake.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          // Boolean flags that don't take values
          if (['json', 'all', 'unread', 'ack', 'include-dead', 'live', 'once', 'help'].includes(key)) {
            flags[key] = true;
          } else {
            flags[key] = next;
            i++;
          }
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function output(data, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else if (humanFormatter) {
    process.stdout.write(`${humanFormatter(data)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  }
}

function printHelp() {
  process.stdout.write(`agy-peers — Local cross-conversation & cross-runtime agent messaging bus

Usage:
  agy-peers init [--json]
  agy-peers doctor [--live] [--json]
  agy-peers peers [--all] [--include-dead] [--runtime <r>] [--type <t>] [--project <p>] [--json]
  agy-peers register <native_id> [--runtime agy-app|agy-cli|claude] [--type main|subagent|side_question] [--alias <a>] [--purpose <p>] [--cwd <dir>] [--json]
  agy-peers join <peer_or_alias> [--alias <a>] [--purpose <p>] [--json]
  agy-peers leave <peer_or_alias> [--json]
  agy-peers send <to> <message> [--from <peer>] [--kind request|reply|fyi] [--thread <id>] [--reply-to <msg_id>] [--max-hops N] [--subject <s>] [--json]
  agy-peers reply <msg_id> <message> [--from <peer>] [--kind reply|fyi] [--json]
  agy-peers cancel <msg_id> [--from <peer>] [--reason <r>] [--json]
  agy-peers inbox <peer_or_alias> [--unread] [--all] [--thread <id>] [--ack] [--json]
  agy-peers thread list [--status <s>] [--json]
  agy-peers thread show <thread_id> [--json]
  agy-peers thread extend <thread_id> <+n> [--json]
  agy-peers thread close <thread_id> [--json]
  agy-peers pause [reason] [--json]
  agy-peers resume [--json]
  agy-peers vscode-wake status | enable | disable [--settings <path>] [--json]
  agy-peers daemon [--once] [--poll-ms N]
  agy-peers hook agy <session-start|pre-tool-use|pre-invocation|stop>
  agy-peers hook claude <session-start|session-end|pre-tool-use|post-tool-use|user-prompt-submit|stop>
`);
}

function resolveSender(db, fromFlag) {
  if (fromFlag) {
    const res = resolvePeerTarget(db, fromFlag);
    if (res.ok) return res.peer.peer_id;
    return fromFlag;
  }
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
    const runtime = detectRuntime({
      artifactDirectoryPath: process.env.ANTIGRAVITY_APP_DATA_DIR || '',
    });
    const peerId = canonicalPeerId(runtime, process.env.ANTIGRAVITY_CONVERSATION_ID);
    registerOrTouchPeer(db, {
      nativeId: process.env.ANTIGRAVITY_CONVERSATION_ID,
      runtime,
      agentType: 'main',
      cwd: process.cwd(),
      runState: 'running',
    });
    return peerId;
  }
  // Operator CLI default identity
  const op = registerOrTouchPeer(db, {
    nativeId: 'operator',
    runtime: 'agy-cli',
    agentType: 'main',
    alias: 'operator',
    title: 'Human CLI Operator',
    cwd: process.cwd(),
    joined: true,
    runState: 'idle',
    wakeCapability: 'hook_only',
  });
  return op.peer_id;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const asJson = Boolean(flags.json);

  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  // Hook & daemon subcommands handle their own stdin/stdout contracts
  if (cmd === 'hook') {
    const harness = positionals[1];
    const event = positionals[2];
    if (harness === 'agy') {
      const { runAgyHook } = await import('../lib/hooks/antigravity.mjs');
      await runAgyHook(event);
      return;
    }
    if (harness === 'claude') {
      const { runClaudeHook } = await import('../lib/hooks/claude-code.mjs');
      await runClaudeHook(event);
      return;
    }
    process.stderr.write(`Unknown hook harness: ${harness}\n`);
    process.exit(2);
  }

  if (cmd === 'vscode-wake') {
    const sub = positionals[1] || 'status';
    const opts = {
      ...(flags.settings ? { settingsPath: flags.settings } : {}),
      ...(flags.symlink ? { symlinkPath: flags.symlink } : {}),
    };
    if (sub === 'status') {
      const res = getVsCodeWakeStatus(opts);
      output(res, asJson, (d) =>
        `VS Code live wake: ${d.enabled ? 'ENABLED' : 'DISABLED'} (current=${d.current_wrapper || 'none'}, chained_next=${d.chained_next_wrapper || 'none'})`,
      );
      return;
    }
    if (sub === 'enable') {
      const res = enableVsCodeWake(opts);
      output(res, asJson, (d) =>
        `Enabled VS Code live wake -> ${d.wrapper_symlink}${d.chained_next_wrapper ? ` (chained to ${d.chained_next_wrapper})` : ''}\n${d.note}`,
      );
      return;
    }
    if (sub === 'disable') {
      const res = disableVsCodeWake(opts);
      output(res, asJson, (d) =>
        `Disabled VS Code live wake (restored=${d.restored_wrapper || 'removed'})`,
      );
      return;
    }
    output({ ok: false, error: `unknown vscode-wake subcommand: ${sub}` }, asJson);
    process.exit(2);
  }

  if (cmd === 'daemon') {
    const { runDaemon } = await import('../lib/delivery.mjs');
    await runDaemon({
      once: Boolean(flags.once),
      pollMs: flags['poll-ms'] ? Number(flags['poll-ms']) : undefined,
      asJson,
    });
    return;
  }

  if (cmd === 'init') {
    const paths = initSecurityFiles();
    const { db } = openDb();
    db.close();
    const res = { ok: true, initialized: true, paths };
    output(res, asJson, (d) => `Initialized agy-peers at ${d.paths.homeDir}`);
    return;
  }

  if (cmd === 'doctor') {
    const report = await runDoctor({ live: Boolean(flags.live) });
    output(report, asJson, (r) => {
      const lines = [
        `agy-peers doctor: ${r.ok ? 'OK' : 'ISSUES FOUND'}`,
        `  Node: ${r.checks.node.version} (${r.checks.node.ok ? 'ok' : 'fail'})`,
        `  SQLite: ${r.checks.sqlite.ok ? `ok (${r.checks.sqlite.journal_mode})` : r.checks.sqlite.error}`,
        `  HMAC key: ${r.checks.security.hmac_key_exists ? `present (mode ${r.checks.security.hmac_key_mode})` : 'missing'}`,
        `  agentapi: ${r.checks.binaries.agentapi_app.path || 'missing'}`,
        `  agy: ${r.checks.binaries.agy.path || 'missing'}`,
        `  claude: ${r.checks.binaries.claude.path || 'missing'}`,
        `  Bus: paused=${r.checks.bus.paused}, peers=${r.checks.bus.peers_joined}/${r.checks.bus.peers_total}, queued=${r.checks.bus.messages_queued}, dead_letter=${r.checks.bus.messages_dead_letter}`,
      ];
      return lines.join('\n');
    });
    process.exit(report.ok ? 0 : 1);
  }

  // All remaining commands operate on the local SQLite bus
  initSecurityFiles();
  const { db, paths } = openDb();
  try {
    if (cmd === 'peers') {
      const now = Date.now();
      const peers = listPeers(db, {
        includeUnjoined: Boolean(flags.all),
        includeDead: Boolean(flags['include-dead']),
        runtime: flags.runtime || null,
        agentType: flags.type || null,
        project: flags.project || null,
      }).map((p) => ({
        ...p,
        last_active_ago: formatTimeAgo(p.last_heartbeat_at, now),
      }));
      const res = { ok: true, count: peers.length, peers };
      output(res, asJson, (d) => {
        if (d.peers.length === 0) return 'No peers registered.';
        return d.peers
          .map(
            (p) =>
              `@${p.alias}  [${p.runtime}/${p.agent_type}]  state=${p.run_state}  active=${p.last_active_ago}  joined=${p.joined}  id=${p.peer_id}${p.title ? `  title="${p.title}"` : ''}${p.purpose ? `  (${p.purpose})` : ''}`,
          )
          .join('\n');
      });
      return;
    }

    if (cmd === 'register') {
      const nativeId = positionals[1];
      if (!nativeId) {
        output({ ok: false, error: 'missing_native_id' }, asJson);
        process.exit(1);
      }
      const peer = registerOrTouchPeer(db, {
        nativeId,
        runtime: flags.runtime || 'agy-app',
        agentType: flags.type || 'main',
        alias: flags.alias,
        purpose: flags.purpose,
        title: flags.title,
        cwd: flags.cwd || process.cwd(),
        runState: flags.state || 'idle',
      });
      output({ ok: true, peer }, asJson, (d) => `Registered @${d.peer.alias} (${d.peer.peer_id}) joined=${d.peer.joined}`);
      return;
    }

    if (cmd === 'join') {
      const target = positionals[1];
      if (!target) {
        output({ ok: false, error: 'missing_peer_id' }, asJson);
        process.exit(1);
      }
      const resolved = resolvePeerTarget(db, target);
      if (!resolved.ok) {
        output(resolved, asJson);
        process.exit(1);
      }
      const res = joinBus(db, resolved.peer.peer_id, {
        alias: flags.alias,
        purpose: flags.purpose,
      });
      output(res, asJson, (d) => (d.ok ? `Joined bus: @${d.peer.alias} (${d.peer.peer_id})` : `Error: ${d.error}`));
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'leave') {
      const target = positionals[1];
      if (!target) {
        output({ ok: false, error: 'missing_peer_id' }, asJson);
        process.exit(1);
      }
      const resolved = resolvePeerTarget(db, target);
      if (!resolved.ok) {
        output(resolved, asJson);
        process.exit(1);
      }
      const res = leaveBus(db, resolved.peer.peer_id);
      output(res, asJson, (d) => (d.ok ? `Left bus: @${d.peer.alias} (${d.peer.peer_id})` : `Error: ${d.error}`));
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'send') {
      const to = positionals[1];
      const msg = positionals.slice(2).join(' ');
      if (!to || !msg) {
        output({ ok: false, error: 'usage: agy-peers send <to> <message>' }, asJson);
        process.exit(1);
      }
      const fromPeerId = resolveSender(db, flags.from);
      const res = sendMessage(db, paths, {
        fromPeerId,
        to,
        message: msg,
        kind: flags.kind || 'request',
        threadId: flags.thread || null,
        replyTo: flags['reply-to'] || null,
        maxHops: flags['max-hops'] ? Number(flags['max-hops']) : undefined,
        subject: flags.subject || null,
      });
      output(res, asJson, (d) =>
        d.ok
          ? `Sent ${d.msg_id} (thread=${d.thread_id}, hops=${d.hops}, plan=${d.delivery_plan}${d.deduplicated ? ', deduplicated' : ''})`
          : `Error: ${d.error}${d.hint ? ` — ${d.hint}` : ''}`,
      );
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'reply') {
      const msgId = positionals[1];
      const msg = positionals.slice(2).join(' ');
      if (!msgId || !msg) {
        output({ ok: false, error: 'usage: agy-peers reply <msg_id> <message>' }, asJson);
        process.exit(1);
      }
      const fromPeerId = resolveSender(db, flags.from);
      const res = replyMessage(db, paths, {
        fromPeerId,
        msgId,
        message: msg,
        kind: flags.kind || 'reply',
      });
      output(res, asJson, (d) =>
        d.ok ? `Replied ${d.msg_id} (thread=${d.thread_id}, hops=${d.hops})` : `Error: ${d.error}`,
      );
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'cancel') {
      const msgId = positionals[1];
      if (!msgId) {
        output({ ok: false, error: 'usage: agy-peers cancel <msg_id>' }, asJson);
        process.exit(1);
      }
      const peerId = flags.from ? resolveSender(db, flags.from) : null;
      const res = cancelMessage(db, {
        peerId,
        msgId,
        allowOperator: !flags.from,
        reason: flags.reason || 'cancelled via CLI',
      });
      output(res, asJson, (d) =>
        d.ok
          ? `Cancelled ${d.msg_id} (refunded_hop=${Boolean(d.refunded_hop)})`
          : `Error: ${d.error}${d.delivery_state ? ` (state=${d.delivery_state})` : ''}`,
      );
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'inbox') {
      const target = positionals[1];
      if (!target) {
        output({ ok: false, error: 'missing_peer_id' }, asJson);
        process.exit(1);
      }
      const resolved = resolvePeerTarget(db, target);
      if (!resolved.ok) {
        output(resolved, asJson);
        process.exit(1);
      }
      const unreadOnly = flags.all ? false : true;
      const res = readInbox(db, {
        peerId: resolved.peer.peer_id,
        unreadOnly,
        threadId: flags.thread || null,
        ack: Boolean(flags.ack),
      });
      output(res, asJson, (d) => {
        if (d.messages.length === 0) return 'Inbox empty.';
        return d.messages
          .map(
            (m) =>
              `[${m.msg_id}] (${m.kind}, ${m.delivery_state}) from @${m.from_alias || m.from_peer_id} in ${m.thread_id}:\n  ${m.body}`,
          )
          .join('\n\n');
      });
      return;
    }

    if (cmd === 'thread') {
      const sub = positionals[1];
      if (sub === 'list') {
        const res = listThreads(db, { status: flags.status || null });
        output(res, asJson, (d) =>
          d.threads.length === 0
            ? 'No threads.'
            : d.threads
                .map((t) => `${t.thread_id}  status=${t.status}  hops=${t.hop_count}/${t.max_hops}  subject=${t.subject || '-'}`)
                .join('\n'),
        );
        return;
      }
      if (sub === 'show') {
        const threadId = positionals[2];
        const res = getThreadStatus(db, { threadId });
        output(res, asJson, (d) => {
          if (!d.ok) return `Error: ${d.error}`;
          const hdr = `Thread ${d.thread.thread_id} [${d.thread.status}] hops=${d.thread.hop_count}/${d.thread.max_hops}`;
          const body = d.messages
            .map((m) => `  ${m.msg_id} @${m.from_alias || m.from_peer_id} -> @${m.to_alias || m.to_peer_id} [${m.kind}/${m.delivery_state}]: ${m.body}`)
            .join('\n');
          return `${hdr}\n${body}`;
        });
        process.exit(res.ok ? 0 : 1);
      }
      if (sub === 'extend') {
        const threadId = positionals[2];
        const delta = Number(String(positionals[3] || '').replace(/^\+/, ''));
        if (!threadId || !Number.isFinite(delta) || delta <= 0) {
          output({ ok: false, error: 'usage: agy-peers thread extend <thread_id> <+n>' }, asJson);
          process.exit(1);
        }
        const res = getThreadStatus(db, { threadId, extendBy: delta });
        output(res, asJson, (d) =>
          d.ok ? `Extended ${threadId}: max_hops=${d.thread.max_hops}, status=${d.thread.status}` : `Error: ${d.error}`,
        );
        process.exit(res.ok ? 0 : 1);
      }
      if (sub === 'close') {
        const threadId = positionals[2];
        const res = getThreadStatus(db, { threadId, close: true });
        output(res, asJson, (d) => (d.ok ? `Closed thread ${threadId}` : `Error: ${d.error}`));
        process.exit(res.ok ? 0 : 1);
      }
      output({ ok: false, error: `unknown thread subcommand: ${sub}` }, asJson);
      process.exit(2);
    }

    if (cmd === 'pause') {
      const reason = positionals.slice(1).join(' ') || 'paused by operator';
      const state = pauseBus(db, paths, reason);
      output({ ok: true, ...state }, asJson, (d) => `Bus PAUSED: ${d.reason}`);
      return;
    }

    if (cmd === 'resume') {
      const state = resumeBus(db, paths);
      output({ ok: true, ...state }, asJson, () => 'Bus RESUMED.');
      return;
    }

    if (cmd === 'status') {
      const ps = getPauseState(db, paths);
      const peers = listPeers(db, { includeUnjoined: true });
      const res = { ok: true, pause: ps, peer_count: peers.length };
      output(res, asJson);
      return;
    }

    output({ ok: false, error: `unknown command: ${cmd}` }, asJson);
    process.exit(2);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`agy-peers error: ${err?.message || err}\n`);
  process.exit(1);
});
