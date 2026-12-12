import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { resolveBinaries } from '../config.mjs';

const execFileAsync = promisify(execFile);

/**
 * Wake an idle Antigravity CLI (`agy`) conversation using the verified Probe 0.1e contract:
 *   agy --conversation <id> --output-format json -p <envelope>
 * Strips App ANTIGRAVITY_* env vars so `agy` connects to CLI storage instead of App LS.
 */
export async function deliverCliResume({
  nativeId,
  envelope,
  cwd = null,
  agyBin = resolveBinaries().agy,
  env = process.env,
  timeoutMs = 120_000,
}) {
  if (!agyBin) {
    return { ok: false, permanent: false, error: 'agy_binary_not_found' };
  }
  const cleanEnv = { ...env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('ANTIGRAVITY_')) delete cleanEnv[k];
  }

  const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : undefined;
  // IMPORTANT (Probe 0.1e): `-p` MUST immediately precede the prompt text.
  const args = ['--conversation', nativeId, '--output-format', 'json', '-p', envelope];

  try {
    const { stdout, stderr } = await execFileAsync(agyBin, args, {
      cwd: effectiveCwd,
      env: cleanEnv,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      // fall through
    }
    if (parsed && parsed.status && parsed.status !== 'SUCCESS') {
      const msg = parsed.error || `agy status ${parsed.status}`;
      const permanent = String(msg).toLowerCase().includes('not found');
      return { ok: false, permanent, error: msg };
    }
    return {
      ok: true,
      mode: 'delivered_cli',
      response: parsed?.response ?? stdout,
      stderr,
    };
  } catch (err) {
    const out = err?.stdout?.toString?.('utf8') || '';
    const errText = err?.stderr?.toString?.('utf8') || err?.message || String(err);
    const combined = `${out} ${errText}`.trim();
    const permanent = combined.toLowerCase().includes('not found');
    return { ok: false, permanent, error: combined || 'agy_cli_failed' };
  }
}
