import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidUuid } from './format.mjs';

/**
 * Resolves the root `.gemini` directory, respecting the host override when set.
 */
export function getGeminiDir(overrideDir) {
  if (overrideDir) return overrideDir;
  return process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
}

/**
 * Resolves the writable plugin data directory for persisted caches.
 */
export function getDataDir(overrideDir, geminiDir) {
  if (overrideDir) return overrideDir;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return join(
    getGeminiDir(geminiDir),
    'antigravity',
    'sidecar_data',
    'context-usage',
    'context_usage',
    'data'
  );
}

/**
 * Returns the two supported Antigravity storage roots (App and CLI).
 */
export function getSurfaceRoots(geminiDir) {
  const base = getGeminiDir(geminiDir);
  return [
    { surface: 'app', dir: join(base, 'antigravity') },
    { surface: 'cli', dir: join(base, 'antigravity-cli') },
  ];
}

/**
 * Ensures the target directory exists before writing cache files.
 */
export function ensureDir(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Computes a file fingerprint using only `.db` and `.db-wal` stats.
 * `.db-shm` is intentionally excluded because read-only WAL opens update its mtime.
 */
export function fileFingerprint(dbPath) {
  let mainStat;
  try {
    mainStat = statSync(dbPath);
  } catch {
    return null;
  }
  if (!mainStat.isFile()) return null;

  let walPart = '0:0';
  let latestMtimeMs = mainStat.mtimeMs;
  try {
    const walStat = statSync(`${dbPath}-wal`);
    // A 0-byte WAL carries no uncommitted frames; read-only WAL opens can touch or create one.
    if (walStat.isFile() && walStat.size > 0) {
      walPart = `${walStat.size}:${Math.trunc(walStat.mtimeMs)}`;
      if (walStat.mtimeMs > latestMtimeMs) {
        latestMtimeMs = walStat.mtimeMs;
      }
    }
  } catch {
    // WAL file is absent when checkpointed and idle.
  }

  return {
    fingerprint: `${mainStat.size}:${Math.trunc(mainStat.mtimeMs)}|${walPart}`,
    dbMtimeMs: Math.trunc(latestMtimeMs),
  };
}

/**
 * Locates `<uuid>.db` across App first, then CLI roots.
 */
export function resolveConversationDbPath(conversationId, geminiDir) {
  if (!isValidUuid(conversationId)) return null;
  for (const { surface, dir } of getSurfaceRoots(geminiDir)) {
    const candidate = join(dir, 'conversations', `${conversationId}.db`);
    if (existsSync(candidate)) {
      return { dbPath: candidate, surface };
    }
  }
  return null;
}
