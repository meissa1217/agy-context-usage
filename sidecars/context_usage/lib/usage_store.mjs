import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { ensureDir, fileFingerprint, getDataDir, getGeminiDir, getSurfaceRoots } from './env.mjs';
import { getUsageWindowStart, isValidUuid, normalizeUsagePeriod, roundTo } from './format.mjs';
import {
  bytesAt,
  bytesList,
  decodeFields,
  nested,
  textAt,
  timestampMsAt,
  toBytes,
  uintAt,
} from './proto.mjs';

const INDEX_VERSION = 2;
const MAX_SUBAGENT_DEPTH = 6;
const COLD_CHUNK_SIZE = 25;
const SYNC_DIRTY_THRESHOLD = 20;
const DISK_FLUSH_MIN_INTERVAL_MS = 30_000;

function makeEmptyCurrentUsage(state = 'empty') {
  return {
    state,
    totalTokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    requestCount: 0,
    subagentCount: 0,
    models: [],
  };
}

function modelQualityOf({ slug, displayName, responseModel, modelId }) {
  if (slug) return 4;
  if (displayName) return 3;
  if (responseModel) return 2;
  if (modelId > 0) return 1;
  return 0;
}

function extractEntryFromBytes(bytes, isStep) {
  const root = decodeFields(bytes);
  if (!isStep && bytesAt(root, 1) === undefined) return null;

  const data = isStep ? root : nested(root, 1);
  if (!data) return null;

  const primaryUsageBytes = bytesAt(data, isStep ? 9 : 4);
  let primaryUsage = null;
  if (primaryUsageBytes) {
    primaryUsage = decodeFields(primaryUsageBytes);
  }

  const usages = [];
  if (primaryUsage) usages.push(primaryUsage);

  for (const retryBytes of bytesList(data, isStep ? 28 : 17)) {
    const retryMsg = decodeFields(retryBytes);
    const retryUsageBytes = bytesAt(retryMsg, 2);
    if (retryUsageBytes) {
      usages.push(decodeFields(retryUsageBytes));
    }
  }
  if (usages.length === 0) return null;

  let slug = '';
  let displayName = '';
  let responseModel = '';
  let modelId = 0;

  if (isStep) {
    const modelMsg = nested(data, 24);
    slug = textAt(modelMsg, 12).trim();
    displayName = textAt(modelMsg, 8).trim();
    modelId = uintAt(modelMsg, 1, 0) || (primaryUsage ? uintAt(primaryUsage, 1, 0) : 0);
  } else {
    const planner = nested(root, 3);
    slug = textAt(planner, 28).trim();
    responseModel = textAt(data, 19).trim();
    displayName = textAt(data, 21).trim();
    modelId = uintAt(data, 3, 0) || (primaryUsage ? uintAt(primaryUsage, 1, 0) : 0);
  }

  const timestampMs = isStep
    ? timestampMsAt(nested(data, 1)) ?? timestampMsAt(nested(data, 8))
    : timestampMsAt(nested(nested(data, 9), 4));

  return { slug, displayName, responseModel, modelId, timestampMs, usages };
}

/**
 * Union-Find deduplication across request/trace/response identity keys (`11`, `12`, `7`).
 * Colliding entries keep per-field `Math.max` token counts, highest model quality, and earliest timestamp.
 */
export function dedupRecords(records) {
  const n = records.length;
  if (n <= 1) return records.slice();

  const parent = new Int32Array(n);
  const size = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    parent[i] = i;
    size[i] = 1;
  }

  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const union = (a, b) => {
    let ra = find(a);
    let rb = find(b);
    if (ra === rb) return;
    if (size[ra] < size[rb]) {
      const tmp = ra;
      ra = rb;
      rb = tmp;
    }
    parent[rb] = ra;
    size[ra] += size[rb];
  };

  const keyOwner = new Map();
  for (let i = 0; i < n; i++) {
    const keys = records[i].k;
    if (!keys || keys.length === 0) continue;
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      const existing = keyOwner.get(key);
      if (existing === undefined) {
        keyOwner.set(key, i);
      } else {
        union(existing, i);
      }
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const rec = records[i];
    let merged = groups.get(root);
    if (!merged) {
      merged = {
        s: rec.s,
        sl: rec.sl,
        dn: rec.dn,
        rm: rec.rm,
        mid: rec.mid,
        mq: rec.mq,
        ts: rec.ts,
        tq: rec.tq,
        u: rec.u,
        c: rec.c,
        cw: rec.cw,
        o: rec.o,
        k: rec.k ? rec.k.slice() : [],
      };
      groups.set(root, merged);
      continue;
    }

    if (rec.u > merged.u) merged.u = rec.u;
    if (rec.c > merged.c) merged.c = rec.c;
    if (rec.cw > merged.cw) merged.cw = rec.cw;
    if (rec.o > merged.o) merged.o = rec.o;

    if (rec.mq > merged.mq) {
      merged.mq = rec.mq;
      if (rec.sl) merged.sl = rec.sl;
      if (rec.dn) merged.dn = rec.dn;
      if (rec.rm) merged.rm = rec.rm;
      if (rec.mid > 0) merged.mid = rec.mid;
    } else {
      if (!merged.sl && rec.sl) merged.sl = rec.sl;
      if (!merged.dn && rec.dn) merged.dn = rec.dn;
      if (!merged.rm && rec.rm) merged.rm = rec.rm;
      if (!merged.mid && rec.mid > 0) merged.mid = rec.mid;
    }

    if (rec.tq > merged.tq || (rec.tq === merged.tq && rec.ts > 0 && (merged.ts <= 0 || rec.ts < merged.ts))) {
      merged.ts = rec.ts;
      merged.tq = rec.tq;
    }

    if (!merged.s && rec.s) merged.s = rec.s;
    if (rec.k && rec.k.length > 0) {
      for (const key of rec.k) {
        if (!merged.k.includes(key)) merged.k.push(key);
      }
    }
  }

  return Array.from(groups.values());
}

/**
 * Streams LLM usage metadata from `steps` (`PLANNER_RESPONSE = 15` and `CHECKPOINT = 23`),
 * which carry per-request timestamps without reading `step_payload`. Falls back to or supplements
 * with `gen_metadata` when `steps` is absent/empty or contains an unrecognized numeric model ID.
 */
function parseUsageDb(DatabaseSync, dbPath, sessionId, fallbackTsMs, catalog) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  try {
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Set(tableRows.map((r) => r.name));
    if (!tables.has('gen_metadata') && !tables.has('steps')) {
      return { minTs: 0, maxTs: 0, records: [] };
    }

    let trajectoryTsMs = null;
    if (tables.has('trajectory_metadata_blob')) {
      const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
      const bytes = toBytes(row?.data);
      if (bytes) {
        const root = decodeFields(bytes);
        trajectoryTsMs = timestampMsAt(nested(root, 2));
      }
    }

    const rawEntries = [];
    const learnedByModelId = new Map();

    const recordLearning = (entry) => {
      if (entry.modelId > 0 && (entry.slug || entry.displayName || entry.responseModel)) {
        const prev = learnedByModelId.get(entry.modelId);
        const q = modelQualityOf(entry);
        if (!prev || q > prev.q) {
          learnedByModelId.set(entry.modelId, {
            slug: entry.slug,
            displayName: entry.displayName,
            responseModel: entry.responseModel,
            q,
          });
        }
      }
    };

    let stepEntryCount = 0;
    let hasUnknownModelId = false;

    if (tables.has('steps')) {
      const stepStmt = db.prepare(
        'SELECT idx, metadata FROM steps WHERE step_type IN (15, 23) AND metadata IS NOT NULL'
      );
      for (const row of stepStmt.iterate()) {
        const bytes = toBytes(row?.metadata);
        if (!bytes) continue;
        const entry = extractEntryFromBytes(bytes, true);
        if (!entry) continue;
        stepEntryCount += 1;
        recordLearning(entry);
        rawEntries.push(entry);

        if (!entry.slug) {
          for (const u of entry.usages) {
            const mid = uintAt(u, 1, 0) || entry.modelId;
            if (mid > 0 && (!catalog || !catalog.hasModelId(mid))) {
              hasUnknownModelId = true;
            }
          }
        }
      }
    }

    // Read `gen_metadata` when `steps` yielded no entries (legacy/synthetic DBs) or when
    // an unseen/retired numeric model ID needs slug/displayName self-learning.
    if (tables.has('gen_metadata') && (stepEntryCount === 0 || hasUnknownModelId)) {
      const genStmt = db.prepare('SELECT idx, data FROM gen_metadata');
      for (const row of genStmt.iterate()) {
        const bytes = toBytes(row?.data);
        if (!bytes) continue;
        const entry = extractEntryFromBytes(bytes, false);
        if (!entry) continue;
        recordLearning(entry);
        rawEntries.push(entry);
      }
    }

    const candidates = [];
    for (const entry of rawEntries) {
      const ts = entry.timestampMs ?? trajectoryTsMs ?? fallbackTsMs;
      const tq = entry.timestampMs !== null ? 2 : trajectoryTsMs !== null ? 1 : 0;

      for (const usage of entry.usages) {
        const uncached = uintAt(usage, 2, 0);
        const cacheWrite = uintAt(usage, 4, 0);
        const cached = uintAt(usage, 5, 0);
        const output = Math.max(uintAt(usage, 3, 0), uintAt(usage, 9, 0) + uintAt(usage, 10, 0));
        if (uncached + cacheWrite + cached + output === 0) continue;

        const modelId = uintAt(usage, 1, 0) || entry.modelId;
        let slug = '';
        let displayName = '';
        let responseModel = '';

        if (modelId === 0 || entry.modelId === 0 || entry.modelId === modelId) {
          slug = entry.slug;
          displayName = entry.displayName;
          responseModel = entry.responseModel;
        }
        if (!slug && modelId > 0) {
          const learned = learnedByModelId.get(modelId);
          if (learned) {
            slug = learned.slug || slug;
            displayName = displayName || learned.displayName;
            responseModel = responseModel || learned.responseModel;
          }
        }

        const keys = [];
        for (const fn of [11, 12, 7]) {
          const id = textAt(usage, fn).trim();
          if (id) keys.push(`${fn}:${id}`);
        }

        candidates.push({
          s: sessionId,
          sl: slug,
          dn: displayName,
          rm: responseModel,
          mid: modelId,
          mq: modelQualityOf({ slug, displayName, responseModel, modelId }),
          ts: Math.trunc(ts || 0),
          tq,
          u: uncached,
          c: cached,
          cw: cacheWrite,
          o: output,
          k: keys,
        });
      }
    }

    const records = dedupRecords(candidates);
    let minTs = 0;
    let maxTs = 0;
    for (const r of records) {
      if (r.ts > 0) {
        if (minTs === 0 || r.ts < minTs) minTs = r.ts;
        if (r.ts > maxTs) maxTs = r.ts;
      }
    }
    return { minTs, maxTs, records };
  } finally {
    db.close();
  }
}

function aggregateRecords(records, catalog) {
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;

  const byModel = new Map();
  const sessions = new Set();

  for (const r of records) {
    uncachedInputTokens += r.u;
    cachedInputTokens += r.c;
    cacheWriteTokens += r.cw;
    outputTokens += r.o;
    if (r.s) sessions.add(r.s);

    const modelName = catalog.resolveBaseModelName({
      slug: r.sl,
      displayName: r.dn,
      responseModel: r.rm,
      modelId: r.mid,
    });
    const recInput = r.u + r.cw + r.c;
    const recTotal = recInput + r.o;
    let bucket = byModel.get(modelName);
    if (!bucket) {
      bucket = { name: modelName, tokens: 0, input: 0, cached: 0 };
      byModel.set(modelName, bucket);
    }
    bucket.tokens += recTotal;
    bucket.input += recInput;
    bucket.cached += r.c;
  }

  const inputTokens = uncachedInputTokens + cacheWriteTokens + cachedInputTokens;
  const totalTokens = inputTokens + outputTokens;
  const cacheHitRate = inputTokens > 0 ? roundTo(cachedInputTokens / inputTokens, 4) : 0;

  const models = Array.from(byModel.values())
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
    .map((m) => ({
      name: m.name,
      tokens: m.tokens,
      share: totalTokens > 0 ? roundTo(m.tokens / totalTokens, 4) : 0,
      cacheHitRate: m.input > 0 ? roundTo(m.cached / m.input, 4) : 0,
    }));

  return {
    totalTokens,
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate,
    requestCount: records.length,
    sessionIds: sessions,
    models,
  };
}

function shortHash(input) {
  return createHash('sha1').update(input).digest('hex').slice(0, 16);
}

/**
 * Creates a decoupled Usage store with a single-conversation (+ subagents) fast path
 * and a persistent, incrementally updated disk index for global calendar periods.
 */
export function createUsageStore({
  DatabaseSync,
  catalog,
  geminiDir,
  dataDir,
  timeZone,
  coldChunkSize = COLD_CHUNK_SIZE,
  syncDirtyThreshold = SYNC_DIRTY_THRESHOLD,
}) {
  const resolvedGeminiDir = getGeminiDir(geminiDir);
  const resolvedDataDir = getDataDir(dataDir, resolvedGeminiDir);
  const indexPath = join(resolvedDataDir, 'usage-index-v1.json');

  const fileCache = new Map(); // realPath -> { fingerprint, minTs, maxTs, records }
  const summaryCache = new Map(); // summaryDbPath -> { fingerprint, parentToChildren }
  const globalResultCache = new Map(); // period -> { etag, payload }

  let diskLoaded = false;
  let diskDirty = false;
  let lastDiskWriteMs = 0;
  let coldBuildPromise = null;
  let coldBuildActive = false;

  function teachCatalog(records) {
    for (const r of records) {
      if (r.mid > 0 || r.sl || r.dn) {
        catalog.learnFromMetadata({
          modelId: r.mid,
          slug: r.sl,
          displayName: r.dn,
        });
      }
    }
  }

  function loadDiskIndexOnce() {
    if (diskLoaded) return;
    diskLoaded = true;
    if (!existsSync(indexPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf-8'));
      if (parsed?.version !== INDEX_VERSION || !parsed.files || typeof parsed.files !== 'object') {
        return;
      }
      for (const [realPath, entry] of Object.entries(parsed.files)) {
        if (!entry || typeof entry.fingerprint !== 'string' || !Array.isArray(entry.records)) {
          continue;
        }
        if (!fileCache.has(realPath)) {
          fileCache.set(realPath, {
            fingerprint: entry.fingerprint,
            minTs: Number(entry.minTs || 0),
            maxTs: Number(entry.maxTs || 0),
            records: entry.records,
          });
          teachCatalog(entry.records);
        }
      }
    } catch {
      // Corrupt or incomplete disk index will be rebuilt incrementally.
    }
  }

  function persistDiskIndex(force = false) {
    if (!diskDirty) return;
    // Merge existing on-disk index first so an active-session-only flush never wipes historical entries.
    if (!diskLoaded) {
      loadDiskIndexOnce();
    }
    const now = Date.now();
    if (!force && lastDiskWriteMs > 0 && now - lastDiskWriteMs < DISK_FLUSH_MIN_INTERVAL_MS) {
      return;
    }
    try {
      ensureDir(resolvedDataDir);
      const files = {};
      for (const [realPath, entry] of fileCache.entries()) {
        files[realPath] = {
          fingerprint: entry.fingerprint,
          minTs: entry.minTs,
          maxTs: entry.maxTs,
          records: entry.records,
        };
      }
      const tmpPath = `${indexPath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ version: INDEX_VERSION, files }), 'utf-8');
      renameSync(tmpPath, indexPath);
      diskDirty = false;
      lastDiskWriteMs = now;
    } catch {
      // Non-fatal: in-memory index remains valid.
    }
  }

  function readSummaryTreeForRoot(rootDir) {
    const dbPath = join(rootDir, 'conversation_summaries.db');
    const fp = fileFingerprint(dbPath);
    if (!fp) {
      summaryCache.delete(dbPath);
      return { fingerprint: '0', parentToChildren: new Map() };
    }
    const cached = summaryCache.get(dbPath);
    if (cached && cached.fingerprint === fp.fingerprint) {
      return cached;
    }

    const parentToChildren = new Map();
    const addEdge = (parentId, childId) => {
      if (!parentId || !childId || parentId === childId) return;
      let children = parentToChildren.get(parentId);
      if (!children) {
        children = new Set();
        parentToChildren.set(parentId, children);
      }
      children.add(childId);
    };

    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const tables = new Set(tableRows.map((r) => r.name));
      if (tables.has('conversation_summaries')) {
        const stmt = db.prepare(
          "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id != ''"
        );
        for (const row of stmt.iterate()) {
          addEdge(String(row.parent_conversation_id || '').trim(), String(row.conversation_id || '').trim());
        }
      }
      if (tables.has('conversation_parents')) {
        const stmt = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents');
        for (const row of stmt.iterate()) {
          addEdge(String(row.parent_id || '').trim(), String(row.conversation_id || '').trim());
        }
      }
    } catch {
      if (cached) return cached;
      return { fingerprint: 'err', parentToChildren: new Map() };
    } finally {
      try {
        db?.close();
      } catch {}
    }

    const entry = { fingerprint: fp.fingerprint, parentToChildren };
    summaryCache.set(dbPath, entry);
    return entry;
  }

  /**
   * Downward-only BFS over App & CLI `conversation_summaries.db` to collect spawned subagents.
   */
  function getDescendants(rootId) {
    const parentToChildren = new Map();
    const fpParts = [];

    for (const { dir } of getSurfaceRoots(resolvedGeminiDir)) {
      const tree = readSummaryTreeForRoot(dir);
      fpParts.push(tree.fingerprint);
      for (const [p, kids] of tree.parentToChildren.entries()) {
        let merged = parentToChildren.get(p);
        if (!merged) {
          merged = new Set();
          parentToChildren.set(p, merged);
        }
        for (const k of kids) merged.add(k);
      }
    }

    const visited = new Set([rootId]);
    const descendants = [];
    let frontier = [rootId];

    for (let depth = 0; depth < MAX_SUBAGENT_DEPTH && frontier.length > 0; depth++) {
      const nextFrontier = [];
      for (const id of frontier) {
        const kids = parentToChildren.get(id);
        if (!kids) continue;
        for (const childId of kids) {
          if (visited.has(childId) || !isValidUuid(childId)) continue;
          visited.add(childId);
          descendants.push(childId);
          nextFrontier.push(childId);
        }
      }
      frontier = nextFrontier;
    }

    return { descendants, summaryFp: fpParts.join('|') };
  }

  function loadOrParseFile(realPath, sessionId, fp) {
    const existing = fileCache.get(realPath);
    if (existing && existing.fingerprint === fp.fingerprint) {
      return existing;
    }
    try {
      const parsed = parseUsageDb(DatabaseSync, realPath, sessionId, fp.dbMtimeMs, catalog);
      const entry = {
        fingerprint: fp.fingerprint,
        minTs: parsed.minTs,
        maxTs: parsed.maxTs,
        records: parsed.records,
      };
      fileCache.set(realPath, entry);
      teachCatalog(entry.records);
      diskDirty = true;
      return entry;
    } catch {
      return existing || { fingerprint: 'err', minTs: 0, maxTs: 0, records: [] };
    }
  }

  function locateCanonicalFilesForConversation(conversationId) {
    const results = [];
    const seenReal = new Set();
    for (const { dir } of getSurfaceRoots(resolvedGeminiDir)) {
      const candidate = join(dir, 'conversations', `${conversationId}.db`);
      if (!existsSync(candidate)) continue;
      let realPath;
      try {
        realPath = realpathSync(candidate);
      } catch {
        continue;
      }
      if (seenReal.has(realPath)) continue;
      seenReal.add(realPath);
      const fp = fileFingerprint(realPath);
      if (fp) {
        results.push({ realPath, sessionId: conversationId, fp });
      }
    }
    return results;
  }

  /**
   * Fast path for `/api/current`: reads only the active conversation and its descendant subagents.
   */
  function readCurrentUsage(conversationId) {
    if (!isValidUuid(conversationId)) {
      return { fingerprint: 'none', usage: makeEmptyCurrentUsage('no_conversation') };
    }

    const { descendants, summaryFp } = getDescendants(conversationId);
    const targetIds = [conversationId, ...descendants];

    const allRecords = [];
    const fpParts = [summaryFp];
    for (const id of targetIds) {
      const files = locateCanonicalFilesForConversation(id);
      for (const { realPath, sessionId, fp } of files) {
        const entry = loadOrParseFile(realPath, sessionId, fp);
        fpParts.push(`${sessionId}:${entry.fingerprint}`);
        for (const r of entry.records) {
          allRecords.push(r);
        }
      }
    }

    const deduped = dedupRecords(allRecords);
    if (deduped.length === 0) {
      return {
        fingerprint: shortHash(fpParts.join(';')),
        usage: makeEmptyCurrentUsage('empty'),
      };
    }

    const agg = aggregateRecords(deduped, catalog);
    let subagentCount = 0;
    for (const sid of agg.sessionIds) {
      if (sid !== conversationId) subagentCount += 1;
    }

    return {
      fingerprint: shortHash(fpParts.join(';')),
      usage: {
        state: 'ready',
        totalTokens: agg.totalTokens,
        inputTokens: agg.inputTokens,
        uncachedInputTokens: agg.uncachedInputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        cacheWriteTokens: agg.cacheWriteTokens,
        outputTokens: agg.outputTokens,
        cacheHitRate: agg.cacheHitRate,
        requestCount: agg.requestCount,
        subagentCount,
        models: agg.models,
      },
    };
  }

  function scanSurfaceConversationFiles() {
    const discovered = [];
    const seenReal = new Set();

    for (const { dir } of getSurfaceRoots(resolvedGeminiDir)) {
      const convDir = join(dir, 'conversations');
      if (!existsSync(convDir)) continue;
      let names;
      try {
        names = readdirSync(convDir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.db')) continue;
        const fullPath = join(convDir, name);
        let realPath;
        try {
          realPath = realpathSync(fullPath);
        } catch {
          continue;
        }
        if (seenReal.has(realPath)) continue;
        seenReal.add(realPath);

        const fp = fileFingerprint(realPath);
        if (!fp) continue;
        const sessionId = basename(name, '.db');
        discovered.push({ realPath, sessionId, fp });
      }
    }
    return discovered;
  }

  function startBackgroundColdBuild(dirtyList) {
    if (coldBuildActive) return coldBuildPromise;
    coldBuildActive = true;
    coldBuildPromise = new Promise((resolve) => {
      let idx = 0;
      const step = () => {
        const end = Math.min(idx + coldChunkSize, dirtyList.length);
        for (; idx < end; idx++) {
          const item = dirtyList[idx];
          loadOrParseFile(item.realPath, item.sessionId, item.fp);
        }
        if (idx < dirtyList.length) {
          setImmediate(step);
        } else {
          coldBuildActive = false;
          persistDiskIndex(true);
          resolve();
        }
      };
      setImmediate(step);
    });
    return coldBuildPromise;
  }

  /**
   * Global period aggregation (`today` / `week` / `month` / `24h` / `7d` / `30d`) backed by the persistent disk index.
   * Large cold builds run in non-blocking `setImmediate` chunks and report `loading: true` until ready.
   */
  function readGlobalUsage(period = 'today', nowMs = Date.now(), tz = timeZone) {
    const normalizedPeriod = normalizeUsagePeriod(period);
    loadDiskIndexOnce();

    if (coldBuildActive) {
      return {
        etag: `u:${normalizedPeriod}:loading`,
        period: normalizedPeriod,
        loading: true,
        sessionCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        cacheHitRate: 0,
        requestCount: 0,
        models: [],
      };
    }

    const discovered = scanSurfaceConversationFiles();
    const presentPaths = new Set();
    const dirty = [];

    for (const item of discovered) {
      presentPaths.add(item.realPath);
      const cached = fileCache.get(item.realPath);
      if (!cached || cached.fingerprint !== item.fp.fingerprint) {
        dirty.push(item);
      }
    }

    for (const key of Array.from(fileCache.keys())) {
      if (!presentPaths.has(key)) {
        fileCache.delete(key);
        diskDirty = true;
      }
    }

    if (dirty.length > syncDirtyThreshold) {
      startBackgroundColdBuild(dirty);
      return {
        etag: `u:${normalizedPeriod}:loading`,
        period: normalizedPeriod,
        loading: true,
        sessionCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        cacheHitRate: 0,
        requestCount: 0,
        models: [],
      };
    }

    for (const item of dirty) {
      loadOrParseFile(item.realPath, item.sessionId, item.fp);
    }
    if (diskDirty) {
      persistDiskIndex(false);
    }

    const windowStartMs = getUsageWindowStart(normalizedPeriod, nowMs, tz);
    const inWindowEntries = [];
    const fpParts = [];

    for (const item of discovered) {
      const entry = fileCache.get(item.realPath);
      if (!entry || entry.records.length === 0) continue;
      if (entry.maxTs < windowStartMs) continue;
      inWindowEntries.push(entry);
      fpParts.push(`${item.sessionId}:${entry.fingerprint}`);
    }

    fpParts.sort();
    const etag = `u:${normalizedPeriod}:${windowStartMs}:v${catalog.version}:${shortHash(fpParts.join(';'))}`;
    const cachedPeriod = globalResultCache.get(normalizedPeriod);
    if (cachedPeriod && cachedPeriod.etag === etag) {
      return cachedPeriod.payload;
    }

    const windowRecords = [];
    for (const entry of inWindowEntries) {
      for (const r of entry.records) {
        if (r.ts >= windowStartMs && r.ts <= nowMs) {
          windowRecords.push(r);
        }
      }
    }

    const deduped = dedupRecords(windowRecords);
    const agg = aggregateRecords(deduped, catalog);

    const payload = {
      etag,
      period: normalizedPeriod,
      loading: false,
      sessionCount: agg.sessionIds.size,
      totalTokens: agg.totalTokens,
      inputTokens: agg.inputTokens,
      uncachedInputTokens: agg.uncachedInputTokens,
      cachedInputTokens: agg.cachedInputTokens,
      cacheWriteTokens: agg.cacheWriteTokens,
      outputTokens: agg.outputTokens,
      cacheHitRate: agg.cacheHitRate,
      requestCount: agg.requestCount,
      models: agg.models,
    };
    globalResultCache.set(normalizedPeriod, { etag, payload });
    return payload;
  }

  function waitForWarm() {
    return coldBuildPromise || Promise.resolve();
  }

  function flush() {
    persistDiskIndex(true);
  }

  return {
    readCurrentUsage,
    readGlobalUsage,
    waitForWarm,
    flush,
  };
}
