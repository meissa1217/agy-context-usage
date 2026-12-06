import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { ensureDir, getDataDir, getGeminiDir } from './env.mjs';

const CATALOG_TTL_MS = 10 * 60 * 1000;
const RETRY_BACKOFF_MS = 15 * 1000;
const RPC_TIMEOUT_MS = 4000;
const PLACEHOLDER_RE = /^MODEL_PLACEHOLDER_M(\d+)$/i;

const MAX_TIER_LAYERS = 3;

const ACRONYMS = new Map([
  ['gpt', 'GPT'],
  ['oss', 'OSS'],
  ['ai', 'AI'],
]);

const EFFORT_LEVEL_SRC =
  '(?:x+[\\s-]?(?:high|low)|(?:extra|very)[\\s-]+(?:high|low)|minimal|low|medium|high|max|none|off)';
const EFFORT_LABEL_SRC = '(?:thinking|effort|reasoning)';
const COMPOUND_THINKING_SRC = '(?:no|extended|deep)[\\s-]+(?:thinking|reasoning)';
const QUALIFIER_WORD_SRC = '(?:thinking|reasoning|extended|fast|tiered|preview)';

const DISPLAY_TIER_ITEM_RE = new RegExp(
  `^(?:${EFFORT_LABEL_SRC}(?:\\s*[:\\-]\\s*|\\s+)${EFFORT_LEVEL_SRC}|${EFFORT_LEVEL_SRC}(?:\\s+${EFFORT_LABEL_SRC})?|${COMPOUND_THINKING_SRC}|${QUALIFIER_WORD_SRC})$`,
  'i'
);
const TRAILING_PARENS_RE = /\s*\(([^()]+)\)\s*$/;

const SLUG_EFFORT_LEVEL_SRC = '(?:x+(?:high|low)|minimal|low|medium|high|max|none|off)';
const SLUG_SINGLE_TIER_RE = new RegExp(`^(?:${SLUG_EFFORT_LEVEL_SRC}|${QUALIFIER_WORD_SRC})$`, 'i');
const SLUG_COMPOUND_PAIR_RE = new RegExp(
  `^(?:x+-(?:high|low)|(?:extra|very)-(?:high|low)|(?:no|extended|deep)-(?:thinking|reasoning)|${EFFORT_LABEL_SRC}-${SLUG_EFFORT_LEVEL_SRC}|${SLUG_EFFORT_LEVEL_SRC}-${EFFORT_LABEL_SRC})$`,
  'i'
);

/**
 * Extracts the protobuf numeric model enum (`1000 + N`) from a placeholder enum string
 * such as `MODEL_PLACEHOLDER_M532`. Returns `0` when the string does not match.
 */
export function parsePlaceholderModelId(placeholder) {
  if (typeof placeholder !== 'string') return 0;
  const match = PLACEHOLDER_RE.exec(placeholder.trim());
  if (!match) return 0;
  return 1000 + Number(match[1]);
}

function capitalizeWord(word) {
  if (!word) return '';
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

function formatTierLabel(rawTier) {
  const normalized = rawTier.trim().replace(/^(x+)[\s-]+(high|low)$/i, '$1$2');
  return normalized
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part) => {
      const xMatch = /^(x+)(high|low)$/i.exec(part);
      if (xMatch) {
        return `${xMatch[1].toUpperCase()}${capitalizeWord(xMatch[2])}`;
      }
      return capitalizeWord(part);
    })
    .join(' ');
}

function isDisplayTierGroup(rawContent) {
  const trimmed = rawContent.trim();
  if (!trimmed) return false;
  const items = trimmed.split(/\s*[,/]\s*/);
  for (const item of items) {
    if (!item || !DISPLAY_TIER_ITEM_RE.test(item)) {
      return false;
    }
  }
  return true;
}

function splitSlugTiers(parts) {
  const baseParts = parts.slice();
  const tiers = [];

  while (tiers.length < MAX_TIER_LAYERS) {
    if (baseParts.length > 2) {
      const lastTwo = `${baseParts[baseParts.length - 2]}-${baseParts[baseParts.length - 1]}`;
      if (SLUG_COMPOUND_PAIR_RE.test(lastTwo)) {
        baseParts.splice(-2, 2);
        tiers.unshift(formatTierLabel(lastTwo));
        continue;
      }
    }
    if (baseParts.length > 1 && SLUG_SINGLE_TIER_RE.test(baseParts[baseParts.length - 1])) {
      tiers.unshift(formatTierLabel(baseParts.pop()));
      continue;
    }
    break;
  }

  return { baseParts, tiers };
}

function formatBaseParts(parts) {
  const words = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (/^\d+$/.test(part) && words.length > 0 && /\d$/.test(words[words.length - 1])) {
      words[words.length - 1] += `.${part}`;
    } else if (ACRONYMS.has(lower)) {
      words.push(ACRONYMS.get(lower));
    } else if (/^\d/.test(part)) {
      words.push(part.toUpperCase());
    } else {
      words.push(capitalizeWord(part));
    }
  }
  return words.join(' ').replace(/\bGPT OSS\b/g, 'GPT-OSS');
}

/**
 * Algorithmically formats a model slug into a readable display label when
 * the Language Server omits `displayName`.
 */
export function formatModelSlug(slug) {
  if (typeof slug !== 'string') return '';
  const trimmed = slug.trim();
  if (!trimmed) return '';
  if (/\s/.test(trimmed)) return trimmed;

  const parts = trimmed.split('-').filter(Boolean);
  if (parts.length === 0) return trimmed;

  const { baseParts, tiers } = splitSlugTiers(parts);
  const label = formatBaseParts(baseParts);
  return tiers.length > 0 ? `${label} (${tiers.join(', ')})` : label;
}

/**
 * Strips trailing thinking/tier qualifiers from a model display name or slug
 * so variants (e.g. XHigh/High/Medium) merge into one base model family in Usage views.
 */
export function stripThinkingTier(nameOrSlug) {
  if (typeof nameOrSlug !== 'string') return '';
  const trimmed = nameOrSlug.trim();
  if (!trimmed) return '';

  if (!/\s/.test(trimmed) && trimmed.includes('-')) {
    const parts = trimmed.split('-').filter(Boolean);
    if (parts.length === 0) return trimmed;
    const { baseParts } = splitSlugTiers(parts);
    return formatBaseParts(baseParts) || trimmed;
  }

  let result = trimmed;
  for (let i = 0; i < MAX_TIER_LAYERS; i++) {
    const match = TRAILING_PARENS_RE.exec(result);
    if (!match || !isDisplayTierGroup(match[1])) break;
    const next = result.slice(0, match.index).trim();
    if (!next) break;
    result = next;
  }
  return result || trimmed;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Discovers a live Language Server endpoint from environment variables or daemon hub files.
 */
export function discoverLsEndpoint({ lsAddress, csrfToken, geminiDir } = {}) {
  const envAddr = lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const envCsrf = csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (envAddr && envCsrf) {
    return { address: envAddr, csrfToken: envCsrf, httpsPort: 0 };
  }

  const daemonDir = join(getGeminiDir(geminiDir), 'antigravity', 'daemon');
  if (!existsSync(daemonDir)) return null;

  let files;
  try {
    files = readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/.test(f));
  } catch {
    return null;
  }

  const liveCandidates = [];
  for (const name of files) {
    const fullPath = join(daemonDir, name);
    try {
      const stat = statSync(fullPath);
      const parsed = JSON.parse(readFileSync(fullPath, 'utf-8'));
      if (!parsed || !parsed.csrfToken) continue;
      if (!isProcessAlive(Number(parsed.pid))) continue;
      const httpPort = Number(parsed.httpPort || 0);
      const httpsPort = Number(parsed.httpsPort || 0);
      if (!httpPort && !httpsPort) continue;
      liveCandidates.push({
        mtimeMs: stat.mtimeMs,
        address: httpPort ? `127.0.0.1:${httpPort}` : `https://127.0.0.1:${httpsPort}`,
        httpsPort,
        csrfToken: String(parsed.csrfToken),
      });
    } catch {
      // Skip malformed or transient daemon discovery files.
    }
  }

  if (liveCandidates.length === 0) return null;
  liveCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return liveCandidates[0];
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function postJsonRpc(urlStr, csrfToken, bodyObj) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    if (!isLoopbackHost(url.hostname)) {
      reject(new Error(`Refusing non-loopback LS host: ${url.hostname}`));
      return;
    }
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const payload = JSON.stringify(bodyObj);

    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        timeout: RPC_TIMEOUT_MS,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
        },
      },
      (res) => {
        const chunks = [];
        res.on('error', reject);
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(err);
            }
          } else {
            reject(new Error(`LS RPC HTTP ${res.statusCode}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('LS RPC timeout'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function defaultFetchAvailableModels(endpoint) {
  const rpcPath = '/exa.language_server_pb.LanguageServerService/GetAvailableModels';
  const body = { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } };
  const addr = endpoint.address;

  if (/^https?:\/\//i.test(addr)) {
    return postJsonRpc(`${addr.replace(/\/$/, '')}${rpcPath}`, endpoint.csrfToken, body);
  }

  try {
    return await postJsonRpc(`http://${addr}${rpcPath}`, endpoint.csrfToken, body);
  } catch (httpErr) {
    const fallbackHost = endpoint.httpsPort ? `127.0.0.1:${endpoint.httpsPort}` : addr;
    try {
      return await postJsonRpc(`https://${fallbackHost}${rpcPath}`, endpoint.csrfToken, body);
    } catch {
      throw httpErr;
    }
  }
}

/**
 * Normalizes a raw `GetAvailableModels` response payload into a slug-keyed entry map.
 */
export function parseAvailableModelsResponse(payload) {
  const rawModels = payload?.response?.models || payload?.models;
  const entries = new Map();
  if (!rawModels || typeof rawModels !== 'object') return entries;

  for (const [slug, info] of Object.entries(rawModels)) {
    if (!slug || !info || typeof info !== 'object') continue;
    const maxTokens = Number(info.maxTokens || info.max_tokens || 0);
    const displayName = typeof info.displayName === 'string' ? info.displayName.trim() : '';
    const placeholder = typeof info.model === 'string' ? info.model.trim() : '';
    const numericId = parsePlaceholderModelId(placeholder);
    entries.set(slug, {
      slug,
      displayName,
      maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.trunc(maxTokens) : 0,
      placeholder,
      numericId,
    });
  }
  return entries;
}

/**
 * Manages live Language Server model metadata, disk persistence for retired models,
 * numeric ID self-learning, and 3-tier context window limit resolution.
 */
export class ModelCatalog {
  constructor({
    dataDir,
    geminiDir,
    lsAddress,
    csrfToken,
    fetchModels,
    ttlMs = CATALOG_TTL_MS,
    retryBackoffMs = RETRY_BACKOFF_MS,
  } = {}) {
    this.dataDir = getDataDir(dataDir, geminiDir);
    this.geminiDir = getGeminiDir(geminiDir);
    this.catalogPath = join(this.dataDir, 'model-catalog.json');
    this.lsAddress = lsAddress || '';
    this.csrfToken = csrfToken || '';
    this.fetchModels = fetchModels || defaultFetchAvailableModels;
    this.ttlMs = ttlMs;
    this.retryBackoffMs = retryBackoffMs;

    this.liveBySlug = new Map();
    this.diskBySlug = new Map();
    this.numericToSlug = new Map();
    this.learnedDisplayBySlug = new Map();

    this.fetchedAt = 0;
    this.lastAttemptAt = 0;
    this.inFlight = null;
    this.version = 1;

    this._loadDiskCatalog();
  }

  _loadDiskCatalog() {
    if (!existsSync(this.catalogPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.catalogPath, 'utf-8'));
      const models = parsed?.models;
      if (!models || typeof models !== 'object') return;
      for (const [slug, item] of Object.entries(models)) {
        if (!slug || !item || typeof item !== 'object') continue;
        const maxTokens = Number(item.maxTokens || 0);
        const displayName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
        const placeholder = typeof item.placeholder === 'string' ? item.placeholder.trim() : '';
        const numericId = Number(item.numericId || 0) || parsePlaceholderModelId(placeholder);
        this.diskBySlug.set(slug, {
          slug,
          displayName,
          maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.trunc(maxTokens) : 0,
          placeholder,
          numericId,
        });
        if (numericId > 0) {
          this.numericToSlug.set(numericId, slug);
        }
      }
    } catch {
      // Ignore corrupt disk cache; live LS fetch will rebuild it.
    }
  }

  _persistDiskCatalog() {
    try {
      ensureDir(this.dataDir);
      const serialized = {};
      for (const [slug, item] of this.diskBySlug.entries()) {
        serialized[slug] = {
          displayName: item.displayName || '',
          maxTokens: item.maxTokens || 0,
          placeholder: item.placeholder || '',
          numericId: item.numericId || 0,
        };
      }
      const tmpPath = `${this.catalogPath}.${process.pid}.tmp`;
      writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, updatedAt: Date.now(), models: serialized }, null, 2),
        'utf-8'
      );
      renameSync(tmpPath, this.catalogPath);
    } catch {
      // Non-fatal: in-memory catalog remains authoritative for this process.
    }
  }

  /**
   * Triggers a non-blocking background refresh when the TTL has expired.
   */
  triggerBackgroundRefresh(nowMs = Date.now()) {
    if (this.inFlight) return;
    if (this.fetchedAt > 0 && nowMs - this.fetchedAt < this.ttlMs) return;
    if (this.lastAttemptAt > 0 && nowMs - this.lastAttemptAt < this.retryBackoffMs) return;
    void this.refreshNow(nowMs).catch(() => {});
  }

  /**
   * Fetches the live model catalog from the local Language Server and merges it into disk storage.
   * Updates `fetchedAt` only when the request succeeds.
   */
  async refreshNow(nowMs = Date.now()) {
    if (this.inFlight) return this.inFlight;
    this.lastAttemptAt = nowMs;

    const run = (async () => {
      try {
        const endpoint = discoverLsEndpoint({
          lsAddress: this.lsAddress,
          csrfToken: this.csrfToken,
          geminiDir: this.geminiDir,
        });
        if (!endpoint) return false;

        const payload = await this.fetchModels(endpoint);
        const parsed = parseAvailableModelsResponse(payload);
        if (parsed.size === 0) return false;

        this.liveBySlug = parsed;
        for (const [slug, entry] of parsed.entries()) {
          const prev = this.diskBySlug.get(slug);
          this.diskBySlug.set(slug, {
            slug,
            displayName: entry.displayName || prev?.displayName || '',
            maxTokens: entry.maxTokens || prev?.maxTokens || 0,
            placeholder: entry.placeholder || prev?.placeholder || '',
            numericId: entry.numericId || prev?.numericId || 0,
          });
          if (entry.numericId > 0) {
            this.numericToSlug.set(entry.numericId, slug);
          }
        }

        this.fetchedAt = Date.now();
        this.version += 1;
        this._persistDiskCatalog();
        return true;
      } catch {
        return false;
      } finally {
        if (this.inFlight === run) {
          this.inFlight = null;
        }
      }
    })();

    this.inFlight = run;
    return run;
  }

  /**
   * Self-learns numeric model IDs and display names observed in local `gen_metadata` records.
   */
  learnFromMetadata({ modelId = 0, slug = '', displayName = '' } = {}) {
    const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
    const cleanDisplay = typeof displayName === 'string' ? displayName.trim() : '';
    let changed = false;

    if (modelId > 0 && cleanSlug && !this.numericToSlug.has(modelId)) {
      this.numericToSlug.set(modelId, cleanSlug);
      changed = true;
    }
    if (cleanSlug && cleanDisplay && !this.learnedDisplayBySlug.has(cleanSlug)) {
      this.learnedDisplayBySlug.set(cleanSlug, cleanDisplay);
      changed = true;
    }
    if (changed) {
      this.version += 1;
    }
  }

  hasModelId(modelId) {
    return modelId > 0 && this.numericToSlug.has(modelId);
  }

  _candidateSlugs({ slug = '', responseModel = '', modelId = 0 } = {}) {
    const out = [];
    const push = (val) => {
      if (typeof val !== 'string') return;
      const trimmed = val.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    };
    push(slug);
    if (modelId > 0) push(this.numericToSlug.get(modelId));
    push(responseModel);
    return out;
  }

  /**
   * Resolves the full display name (preserving thinking/tier qualifiers) for Context headers.
   */
  resolveDisplayName({ slug = '', displayName = '', responseModel = '', modelId = 0 } = {}) {
    const candidates = this._candidateSlugs({ slug, responseModel, modelId });

    for (const key of candidates) {
      const live = this.liveBySlug.get(key);
      if (live?.displayName) return live.displayName;
    }
    for (const key of candidates) {
      const disk = this.diskBySlug.get(key);
      if (disk?.displayName) return disk.displayName;
    }
    if (typeof displayName === 'string' && displayName.trim()) {
      return displayName.trim();
    }
    for (const key of candidates) {
      const learned = this.learnedDisplayBySlug.get(key);
      if (learned) return learned;
    }
    if (candidates.length > 0) {
      return formatModelSlug(candidates[0]);
    }
    return modelId > 0 ? `Model ${modelId}` : 'Unknown Model';
  }

  /**
   * Resolves the base model family name (with thinking/tier suffix stripped) for Usage model distribution.
   */
  resolveBaseModelName(info = {}) {
    const full = this.resolveDisplayName(info);
    return stripThinkingTier(full);
  }

  /**
   * Resolves the context window token limit in strict 3-tier order:
   * 1) Live LS `maxTokens` (`native`), 2) Disk catalog `maxTokens` (`native`), 3) DB `cwm[4]` (`budget`).
   */
  resolveContextLimit({ slug = '', responseModel = '', modelId = 0, cwmMaxTokens = 0 } = {}) {
    const candidates = this._candidateSlugs({ slug, responseModel, modelId });

    for (const key of candidates) {
      const live = this.liveBySlug.get(key);
      if (live && live.maxTokens > 0) {
        return { limitTokens: live.maxTokens, limitSource: 'native' };
      }
    }
    for (const key of candidates) {
      const disk = this.diskBySlug.get(key);
      if (disk && disk.maxTokens > 0) {
        return { limitTokens: disk.maxTokens, limitSource: 'native' };
      }
    }
    if (Number.isFinite(cwmMaxTokens) && cwmMaxTokens > 0) {
      return { limitTokens: Math.trunc(cwmMaxTokens), limitSource: 'budget' };
    }
    return { limitTokens: 0, limitSource: null };
  }
}
