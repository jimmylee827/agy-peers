import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHomeDirs, getPaths } from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const REPO_WRAPPER_BIN = path.join(REPO_ROOT, 'bin', 'agy-peers-claude-wrapper');

export function defaultVsCodeSettingsPath() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json');
  }
  return path.join(home, '.config', 'Code', 'User', 'settings.json');
}

export function defaultWrapperSymlinkPath() {
  return path.join(os.homedir(), '.local', 'bin', 'agy-peers-claude-wrapper');
}

function wrapperConfigPaths(overrideHome = null) {
  const paths = getPaths(overrideHome);
  return {
    paths,
    jsonPath: path.join(paths.homeDir, 'claude-wrapper.json'),
    nextPath: path.join(paths.homeDir, 'claude-wrapper.next'),
  };
}

function readWrapperConfig(overrideHome = null) {
  const { jsonPath, nextPath } = wrapperConfigPaths(overrideHome);
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // ignore
  }
  try {
    const next = fs.readFileSync(nextPath, 'utf8').trim();
    if (next) return { next };
  } catch {
    // ignore
  }
  return { next: null };
}

function writeWrapperConfig({ next = null, overrideHome = null }) {
  const { paths, jsonPath, nextPath } = wrapperConfigPaths(overrideHome);
  ensureHomeDirs(paths);
  const payload = { next: next || null, updated_at: Date.now() };
  fs.writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (next) {
    fs.writeFileSync(nextPath, `${next}\n`, { mode: 0o600 });
  } else if (fs.existsSync(nextPath)) {
    fs.unlinkSync(nextPath);
  }
}

function sameExecutable(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Extract the current string value of `"claudeCode.claudeProcessWrapper"` from a JSONC
 * VS Code settings.json file without stripping or modifying user comments.
 */
export function readVsCodeWrapperSetting(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const re = /"claudeCode\.claudeProcessWrapper"\s*:\s*"((?:[^"\\]|\\.)*)"/;
  const m = rawText.match(re);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1];
  }
}

/**
 * Surgically update or insert `"claudeCode.claudeProcessWrapper"` in VS Code JSONC settings.json
 * while preserving all existing comments and formatting.
 */
export function upsertVsCodeWrapperSetting(rawText, newValue) {
  const serialized = JSON.stringify(newValue);
  const propRe = /("claudeCode\.claudeProcessWrapper"\s*:\s*)"(?:[^"\\]|\\.)*"/;
  if (propRe.test(rawText)) {
    return rawText.replace(propRe, `$1${serialized}`);
  }
  const trimmed = rawText.trim();
  if (!trimmed || trimmed === '{}') {
    return `{\n  "claudeCode.claudeProcessWrapper": ${serialized}\n}\n`;
  }
  const lastBrace = rawText.lastIndexOf('}');
  if (lastBrace === -1) {
    throw new Error('VS Code settings.json is not a valid JSON object');
  }
  const before = rawText.slice(0, lastBrace).replace(/\s+$/, '');
  const after = rawText.slice(lastBrace);
  const needsComma = before.length > 0 && !before.endsWith('{') && !before.endsWith(',');
  return `${before}${needsComma ? ',' : ''}\n  "claudeCode.claudeProcessWrapper": ${serialized}\n${after}`;
}

/**
 * Surgically remove `"claudeCode.claudeProcessWrapper"` line from VS Code JSONC settings.json.
 */
export function removeVsCodeWrapperSetting(rawText) {
  const lineRe = /^[ \t]*"claudeCode\.claudeProcessWrapper"\s*:\s*"(?:[^"\\]|\\.)*"[ \t]*,?[ \t]*\r?\n?/m;
  if (!lineRe.test(rawText)) return rawText;
  let updated = rawText.replace(lineRe, '');
  // Clean up any trailing comma left directly before the closing `}`
  updated = updated.replace(/,(\s*)\}(\s*)$/, '$1}$2');
  return updated;
}

export function getVsCodeWakeStatus({
  settingsPath = defaultVsCodeSettingsPath(),
  symlinkPath = defaultWrapperSymlinkPath(),
  overrideHome = null,
} = {}) {
  const settingsExists = fs.existsSync(settingsPath);
  const raw = settingsExists ? fs.readFileSync(settingsPath, 'utf8') : '';
  const currentSetting = readVsCodeWrapperSetting(raw);
  const symlinkExists = fs.existsSync(symlinkPath);
  const cfg = readWrapperConfig(overrideHome);
  const enabled = Boolean(
    currentSetting &&
      (sameExecutable(currentSetting, symlinkPath) || sameExecutable(currentSetting, REPO_WRAPPER_BIN)),
  );
  return {
    ok: true,
    enabled,
    settings_path: settingsPath,
    settings_exists: settingsExists,
    current_wrapper: currentSetting,
    chained_next_wrapper: cfg.next || null,
    wrapper_symlink: symlinkPath,
    wrapper_symlink_ok: symlinkExists && sameExecutable(symlinkPath, REPO_WRAPPER_BIN),
  };
}

export function enableVsCodeWake({
  settingsPath = defaultVsCodeSettingsPath(),
  symlinkPath = defaultWrapperSymlinkPath(),
  overrideHome = null,
} = {}) {
  // 1. Ensure repo wrapper is executable and symlinked into ~/.local/bin
  fs.chmodSync(REPO_WRAPPER_BIN, 0o755);
  fs.chmodSync(path.join(REPO_ROOT, 'bin', 'agy-peers-claude-bridge.mjs'), 0o755);
  fs.mkdirSync(path.dirname(symlinkPath), { recursive: true });
  try {
    if (fs.lstatSync(symlinkPath)) fs.unlinkSync(symlinkPath);
  } catch {
    // does not exist yet
  }
  fs.symlinkSync(REPO_WRAPPER_BIN, symlinkPath);

  // 2. Read VS Code settings.json (preserve JSONC comments!)
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const raw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '{}\n';
  const currentSetting = readVsCodeWrapperSetting(raw);
  const existingCfg = readWrapperConfig(overrideHome);

  // Preserve any pre-existing wrapper (e.g. a custom launcher) without clobbering it on re-enable
  let nextWrapper = existingCfg.next || null;
  if (
    currentSetting &&
    !sameExecutable(currentSetting, symlinkPath) &&
    !sameExecutable(currentSetting, REPO_WRAPPER_BIN)
  ) {
    nextWrapper = currentSetting;
  }

  writeWrapperConfig({ next: nextWrapper, overrideHome });

  const updated = upsertVsCodeWrapperSetting(raw, symlinkPath);
  if (updated !== raw) {
    fs.writeFileSync(settingsPath, updated, 'utf8');
  }

  return {
    ok: true,
    enabled: true,
    settings_path: settingsPath,
    wrapper_symlink: symlinkPath,
    chained_next_wrapper: nextWrapper,
    note: 'Reload or reopen Claude Code tabs in VS Code so new tabs launch through the agy-peers stream-json wake wrapper.',
  };
}

export function disableVsCodeWake({
  settingsPath = defaultVsCodeSettingsPath(),
  symlinkPath = defaultWrapperSymlinkPath(),
  overrideHome = null,
} = {}) {
  const cfg = readWrapperConfig(overrideHome);
  const restored = cfg.next || null;

  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const current = readVsCodeWrapperSetting(raw);
    if (
      current &&
      (sameExecutable(current, symlinkPath) || sameExecutable(current, REPO_WRAPPER_BIN))
    ) {
      const updated = restored
        ? upsertVsCodeWrapperSetting(raw, restored)
        : removeVsCodeWrapperSetting(raw);
      if (updated !== raw) {
        fs.writeFileSync(settingsPath, updated, 'utf8');
      }
    }
  }

  writeWrapperConfig({ next: null, overrideHome });

  return {
    ok: true,
    enabled: false,
    settings_path: settingsPath,
    restored_wrapper: restored,
  };
}
