import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDir, getDataDir, getGeminiDir } from './env.mjs';

const VALID_WINDOW_MODES = new Set(['calendar', 'rolling']);
const VALID_GLOBAL_BUCKETS = new Set(['day', 'week', 'month']);

export const DEFAULT_PREFS = Object.freeze({
  windowMode: 'calendar',
  lastGlobalBucket: 'day',
  breakdownExpanded: true,
});

/**
 * Normalizes untrusted preference input against known schema values,
 * falling back to `base` for missing or invalid fields.
 */
export function sanitizePrefs(raw, base = DEFAULT_PREFS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    windowMode: VALID_WINDOW_MODES.has(src.windowMode) ? src.windowMode : base.windowMode,
    lastGlobalBucket: VALID_GLOBAL_BUCKETS.has(src.lastGlobalBucket)
      ? src.lastGlobalBucket
      : base.lastGlobalBucket,
    breakdownExpanded:
      typeof src.breakdownExpanded === 'boolean' ? src.breakdownExpanded : base.breakdownExpanded,
  };
}

/**
 * Persists lightweight UI preferences in the managed sidecar data directory
 * so user habits survive isolated webview origins and sidecar restarts.
 */
export function createPrefsStore({ dataDir, geminiDir } = {}) {
  const resolvedGeminiDir = getGeminiDir(geminiDir);
  const resolvedDataDir = getDataDir(dataDir, resolvedGeminiDir);
  const prefsPath = join(resolvedDataDir, 'prefs.json');

  let current = { ...DEFAULT_PREFS };
  if (existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(prefsPath, 'utf-8'));
      current = sanitizePrefs(parsed, DEFAULT_PREFS);
    } catch {
      // Corrupt or unreadable prefs file falls back to defaults.
    }
  }

  function get() {
    return { ...current };
  }

  function update(patch) {
    const next = sanitizePrefs(patch, current);
    const changed =
      next.windowMode !== current.windowMode ||
      next.lastGlobalBucket !== current.lastGlobalBucket ||
      next.breakdownExpanded !== current.breakdownExpanded;
    current = next;

    if (changed) {
      try {
        ensureDir(resolvedDataDir);
        const tmpPath = `${prefsPath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, JSON.stringify(current), 'utf-8');
        renameSync(tmpPath, prefsPath);
      } catch {
        // Non-fatal: in-memory preferences remain active for this session.
      }
    }
    return { ...current };
  }

  return { get, update };
}
