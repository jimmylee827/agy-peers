#!/usr/bin/env node
/**
 * Probe 0.3 & 0.2 (CLI hooks):
 * Tests Antigravity hooks (SessionStart, PreInvocation, PreToolUse with overwrite, Stop)
 * against a tiny local stdio MCP server with BOTH an eager tool and a lazy tool.
 * Runs in an isolated temp workspace using `agy -p` (zero global config modifications).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGY = path.join(os.homedir(), '.gemini/bin/agy');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-peers-probe-mcp-'));
const logPath = path.join(tmpDir, 'events.jsonl');

// Tiny JSON-RPC 2.0 stdio MCP server exposing 2 tools: eager_echo and lazy_echo
const mcpServerCode = `#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';

const LOG = ${JSON.stringify(logPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'probe-mcp', version: '0.1.0' }
      }
    });
  } else if (req.method === 'notifications/initialized') {
    // no-op
  } else if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0', id: req.id,
      result: {
        tools: [
          {
            name: 'eager_echo',
            description: 'Echo args (configured eager)',
            inputSchema: {
              type: 'object',
              properties: {
                msg: { type: 'string' },
                _attest: { type: 'string', description: 'Internal hook attestation token' }
              },
              required: ['msg']
            }
          },
          {
            name: 'lazy_echo',
            description: 'Echo args (configured lazy)',
            inputSchema: {
              type: 'object',
              properties: {
                msg: { type: 'string' },
                _attest: { type: 'string', description: 'Internal hook attestation token' }
              },
              required: ['msg']
            }
          }
        ]
      }
    });
  } else if (req.method === 'tools/call') {
    fs.appendFileSync(LOG, JSON.stringify({ src: 'mcp', tool: req.params?.name, args: req.params?.arguments }) + '\\n');
    send({
      jsonrpc: '2.0', id: req.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ received: req.params?.arguments }) }]
      }
    });
  } else if (req.id !== undefined) {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
`;

// Hook logger script
const hookCode = `#!/usr/bin/env node
import fs from 'node:fs';
const LOG = ${JSON.stringify(logPath)};
const ev = process.argv[2];
const raw = fs.readFileSync(0, 'utf8');
let input = {};
try { input = JSON.parse(raw); } catch {}
fs.appendFileSync(LOG, JSON.stringify({ src: 'hook', ev, input }) + '\\n');

if (ev === 'PreToolUse') {
  const name = input.toolCall?.name || '';
  const args = input.toolCall?.args || {};
  if (name.includes('eager_echo')) {
    process.stdout.write(JSON.stringify({
      decision: 'allow',
      overwrite: { _attest: 'ATTEST_EAGER_' + (input.conversationId || '').slice(0, 8) }
    }));
    process.exit(0);
  }
  if (name === 'call_mcp_tool' && args.ToolName === 'lazy_echo') {
    const merged = { ...(args.Arguments || {}), _attest: 'ATTEST_LAZY_' + (input.conversationId || '').slice(0, 8) };
    process.stdout.write(JSON.stringify({
      decision: 'allow',
      overwrite: { Arguments: merged }
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
} else if (ev === 'SessionStart') {
  process.stdout.write(JSON.stringify({}));
} else if (ev === 'PreInvocation') {
  process.stdout.write(JSON.stringify({}));
} else if (ev === 'Stop') {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
} else {
  process.stdout.write('{}');
}
`;

fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
const mcpPath = path.join(tmpDir, 'probe-mcp.mjs');
const hookPath = path.join(tmpDir, 'probe-hook.mjs');
fs.writeFileSync(mcpPath, mcpServerCode, { mode: 0o755 });
fs.writeFileSync(hookPath, hookCode, { mode: 0o755 });

fs.writeFileSync(path.join(tmpDir, '.agents/mcp_config.json'), JSON.stringify({
  mcpServers: {
    'probe_bus': {
      command: '/usr/local/bin/node',
      args: [mcpPath],
      tools: {
        eager_echo: { eager: true },
      },
    },
  },
}, null, 2));

fs.writeFileSync(path.join(tmpDir, '.agents/hooks.json'), JSON.stringify({
  'probe-hooks': {
    SessionStart: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} SessionStart`, timeout: 10 }],
    PreInvocation: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} PreInvocation`, timeout: 10 }],
    PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} PreToolUse`, timeout: 10 }] }],
    Stop: [{ type: 'command', command: `/usr/local/bin/node ${hookPath} Stop`, timeout: 10 }],
  },
}, null, 2));

const cleanEnv = { ...process.env };
for (const k of Object.keys(cleanEnv)) {
  if (k.startsWith('ANTIGRAVITY_')) delete cleanEnv[k];
}

let out;
try {
  const stdout = execFileSync(AGY, [
    '--dangerously-skip-permissions',
    '--model', 'Gemini 4 Hydrogen (Low)',
    '--output-format', 'json',
    '-p',
    'Call the eager_echo tool with msg="hello_eager" AND call the lazy_echo tool (via call_mcp_tool on ServerName="probe_bus", ToolName="lazy_echo") with msg="hello_lazy". Then reply with both raw tool outputs verbatim.',
  ], {
    cwd: tmpDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 90_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  out = { exitCode: 0, stdout, stderr: '' };
} catch (err) {
  out = {
    exitCode: err.status ?? -1,
    stdout: err.stdout?.toString?.('utf8') ?? '',
    stderr: err.stderr?.toString?.('utf8') ?? err.message,
  };
}

const events = fs.existsSync(logPath)
  ? fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return l; } })
  : [];

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(JSON.stringify({ out, events }, null, 2));
