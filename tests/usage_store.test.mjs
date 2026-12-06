import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileFingerprint } from '../sidecars/context_usage/lib/env.mjs';
import {
  getCalendarWindowStart,
  getUsageWindowStart,
  normalizeUsagePeriod,
} from '../sidecars/context_usage/lib/format.mjs';
import { ModelCatalog } from '../sidecars/context_usage/lib/model_catalog.mjs';
import { createPrefsStore, DEFAULT_PREFS } from '../sidecars/context_usage/lib/prefs_store.mjs';
import { createUsageStore } from '../sidecars/context_usage/lib/usage_store.mjs';
import { createHandlers } from '../sidecars/context_usage/main.mjs';

function encodeVarint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const out = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) out.push(b | 0x80);
    else {
      out.push(b);
      break;
    }
  }
  return Uint8Array.from(out);
}

function concat(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function fVar(fn, val) {
  return concat(encodeVarint((fn << 3) | 0), encodeVarint(val));
}

function fBytes(fn, payload) {
  const b = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  return concat(encodeVarint((fn << 3) | 2), encodeVarint(b.length), b);
}

function makeUsageMsg({ modelId = 0, uncached = 0, out = 0, cacheWrite = 0, cached = 0, thinking = 0, respOut = 0, reqId = '', traceId = '', respId = '' }) {
  const parts = [];
  if (modelId) parts.push(fVar(1, modelId));
  if (uncached) parts.push(fVar(2, uncached));
  if (out) parts.push(fVar(3, out));
  if (cacheWrite) parts.push(fVar(4, cacheWrite));
  if (cached) parts.push(fVar(5, cached));
  if (respId) parts.push(fBytes(7, respId));
  if (thinking) parts.push(fVar(9, thinking));
  if (respOut) parts.push(fVar(10, respOut));
  if (reqId) parts.push(fBytes(11, reqId));
  if (traceId) parts.push(fBytes(12, traceId));
  return concat(...parts);
}

function makeTimestampMsg(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return concat(fVar(1, sec), fVar(2, nanos));
}

function makeGenData({ slug, displayName, modelId, tsMs, usage, retries = [] }) {
  const chatStart = fBytes(4, makeTimestampMsg(tsMs));
  const chatParts = [
    fVar(3, modelId),
    fBytes(4, usage),
    fBytes(9, chatStart),
    fBytes(21, displayName),
  ];
  for (const retryUsage of retries) {
    chatParts.push(fBytes(17, fBytes(2, retryUsage)));
  }
  return concat(fBytes(1, concat(...chatParts)), fBytes(3, fBytes(28, slug)));
}

function makeCheckpointStepMd({ slug, displayName, modelId, tsMs, retryUsage }) {
  const modelMsg = concat(fVar(1, modelId), fBytes(8, displayName), fBytes(12, slug));
  return concat(
    fBytes(8, makeTimestampMsg(tsMs)),
    fBytes(24, modelMsg),
    fBytes(28, fBytes(2, retryUsage))
  );
}

function createConvDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      metadata BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

function createSummaryDb(dbPath, edges) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES (?, ?)'
  );
  for (const [cid, pid] of edges) {
    ins.run(cid, pid);
  }
  db.close();
}

test('calendar window starts respect local timezone and Monday ISO week start', () => {
  // 2026-12-03 is a Thursday in Asia/Shanghai (+08:00).
  const nowMs = Date.parse('2026-12-03T15:30:00+08:00');
  assert.equal(
    getCalendarWindowStart('today', nowMs, 'Asia/Shanghai'),
    Date.parse('2026-12-03T00:00:00+08:00')
  );
  // Monday of that week is 2026-11-30 00:00:00+08:00.
  assert.equal(
    getCalendarWindowStart('week', nowMs, 'Asia/Shanghai'),
    Date.parse('2026-11-30T00:00:00+08:00')
  );
  // First of the month is 2026-12-01 00:00:00+08:00.
  assert.equal(
    getCalendarWindowStart('month', nowMs, 'Asia/Shanghai'),
    Date.parse('2026-12-01T00:00:00+08:00')
  );
});

test('deduplicates across App and CLI, captures CHECKPOINT step_type=23 calls, aggregates subagents downward only, and caches incrementally on disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-usage-'));
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const grandChildId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const oldChatId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  try {
    const appConvDir = join(root, 'antigravity', 'conversations');
    const cliConvDir = join(root, 'antigravity-cli', 'conversations');
    const ignoredIdeDir = join(root, 'antigravity-ide', 'conversations');
    mkdirSync(appConvDir, { recursive: true });
    mkdirSync(cliConvDir, { recursive: true });
    mkdirSync(ignoredIdeDir, { recursive: true });

    const nowMs = Date.parse('2026-12-04T14:00:00Z');
    const todayTs = Date.parse('2026-12-04T10:00:00Z');
    const thisWeekTs = Date.parse('2026-12-02T10:00:00Z'); // Wednesday of same week (Mon Nov 30)
    const lastMonthTs = Date.parse('2026-11-20T10:00:00Z');

    // Parent DB (App): 1 gen_metadata (with duplicate retry) + 1 CHECKPOINT step_type=23 LLM call.
    const parentDb = createConvDb(join(appConvDir, `${parentId}.db`));
    const u1Partial = makeUsageMsg({
      modelId: 1532,
      uncached: 800,
      cached: 9000,
      out: 400,
      reqId: 'req-parent-1',
    });
    const u1Final = makeUsageMsg({
      modelId: 1532,
      uncached: 1000,
      cached: 9000,
      out: 500,
      thinking: 300,
      respOut: 300, // thinking + respOut = 600 > out (500) -> effective output = 600
      reqId: 'req-parent-1',
      traceId: 'trace-parent-1',
    });
    const gen1 = makeGenData({
      slug: 'gemini-4-neon-high',
      displayName: 'Gemini 4 Neon (High)',
      modelId: 1532,
      tsMs: todayTs,
      usage: u1Final,
      retries: [u1Partial],
    });
    parentDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, gen1, gen1.length);

    // CHECKPOINT step_type=23 call (only in steps, NOT in gen_metadata).
    const ckUsage = makeUsageMsg({
      modelId: 1533,
      uncached: 2000,
      cached: 0,
      out: 400,
      reqId: 'req-checkpoint-1',
    });
    const ckMd = makeCheckpointStepMd({
      slug: 'gemini-4-neon-medium',
      displayName: 'Gemini 4 Neon (Medium)',
      modelId: 1533,
      tsMs: todayTs + 60_000,
      retryUsage: ckUsage,
    });
    parentDb
      .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
      .run(5, 23, 3, ckMd);
    parentDb.close();

    // Duplicate copy of parent req-parent-1 in CLI root (deduplicated via request ID).
    const cliDupDb = createConvDb(join(cliConvDir, `${parentId}.db`));
    cliDupDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, gen1, gen1.length);
    cliDupDb.close();

    // Non-.db legacy file in CLI root (must be skipped cleanly).
    writeFileSync(join(cliConvDir, 'legacy.pb'), Buffer.from([0xff, 0x00, 0xaa, 0xbb]));

    // Extra root `antigravity-ide` is excluded from scanning.
    const ideDb = createConvDb(join(ignoredIdeDir, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.db'));
    const ideGen = makeGenData({
      slug: 'ignored-model',
      displayName: 'Ignored Model',
      modelId: 1999,
      tsMs: todayTs,
      usage: makeUsageMsg({ modelId: 1999, uncached: 999999, out: 1, reqId: 'req-ide-ignored' }),
    });
    ideDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, ideGen, ideGen.length);
    ideDb.close();

    // Child subagent DB (Claude Opus 5.5 High, timestamped last month — still counted in parent's full-lifetime This Chat!).
    const childDb = createConvDb(join(appConvDir, `${childId}.db`));
    const childGen = makeGenData({
      slug: 'claude-opus-5-5-high',
      displayName: 'Claude Opus 5.5 (High)',
      modelId: 1402,
      tsMs: lastMonthTs,
      usage: makeUsageMsg({
        modelId: 1402,
        uncached: 500,
        cached: 4500,
        out: 500,
        reqId: 'req-child-1',
      }),
    });
    childDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, childGen, childGen.length);
    childDb.close();

    // Grandchild subagent DB (Claude Opus 5.5 Low, timestamped this week).
    const grandDb = createConvDb(join(appConvDir, `${grandChildId}.db`));
    const grandGen = makeGenData({
      slug: 'claude-opus-5-5-low',
      displayName: 'Claude Opus 5.5 (Low)',
      modelId: 1405,
      tsMs: thisWeekTs,
      usage: makeUsageMsg({
        modelId: 1405,
        uncached: 1000,
        cached: 3000,
        out: 1000,
        reqId: 'req-grand-1',
      }),
    });
    grandDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, grandGen, grandGen.length);
    grandDb.close();

    // Unrelated older chat (last month).
    const oldDb = createConvDb(join(appConvDir, `${oldChatId}.db`));
    const oldGen = makeGenData({
      slug: 'gemini-4-neon-high',
      displayName: 'Gemini 4 Neon (High)',
      modelId: 1532,
      tsMs: lastMonthTs,
      usage: makeUsageMsg({
        modelId: 1532,
        uncached: 5000,
        cached: 0,
        out: 1000,
        reqId: 'req-old-1',
      }),
    });
    oldDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, oldGen, oldGen.length);
    oldDb.close();

    createSummaryDb(join(root, 'antigravity', 'conversation_summaries.db'), [
      [childId, parentId],
      [grandChildId, childId],
    ]);

    const dataDir = join(root, 'data');
    const catalog = new ModelCatalog({ dataDir, geminiDir: root });
    const store = createUsageStore({
      DatabaseSync,
      catalog,
      geminiDir: root,
      dataDir,
      timeZone: 'UTC',
    });

    // 1. Current conversation (parent) includes full lifetime, child, and grandchild deduplicated.
    const parentCur = store.readCurrentUsage(parentId).usage;
    assert.equal(parentCur.state, 'ready');
    assert.equal(parentCur.requestCount, 4); // parent gen + parent checkpoint + child + grandchild
    assert.equal(parentCur.subagentCount, 2);
    // Input: parent(1000+9000) + ck(2000) + child(500+4500) + grand(1000+3000) = 21000
    assert.equal(parentCur.inputTokens, 21000);
    // Cached: 9000 + 0 + 4500 + 3000 = 16500
    assert.equal(parentCur.cachedInputTokens, 16500);
    // Output: 600 + 400 + 500 + 1000 = 2500
    assert.equal(parentCur.outputTokens, 2500);
    assert.equal(parentCur.totalTokens, 23500);
    // Models merged by base family: Gemini 4 Neon (High + Medium) = 10600 + 2400 = 13000; Claude Opus 5.5 (High + Low) = 5500 + 5000 = 10500
    assert.equal(parentCur.models.length, 2);
    assert.equal(parentCur.models[0].name, 'Gemini 4 Neon');
    assert.equal(parentCur.models[0].tokens, 13000);
    assert.equal(parentCur.models[1].name, 'Claude Opus 5.5');
    assert.equal(parentCur.models[1].tokens, 10500);

    // 2. Opening a child subagent aggregates downward (child + grandchild) without walking up to parent.
    const childCur = store.readCurrentUsage(childId).usage;
    assert.equal(childCur.requestCount, 2);
    assert.equal(childCur.subagentCount, 1);
    assert.equal(childCur.totalTokens, 10500);

    // 3. Global Today includes only parent's 2 today requests (CLI copy deduped, IDE root ignored).
    const today = store.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(today.loading, false);
    assert.equal(today.requestCount, 2);
    assert.equal(today.sessionCount, 1);
    assert.equal(today.totalTokens, 13000);

    // 4. Global Week includes parent (today) + grandchild (Wednesday).
    const week = store.readGlobalUsage('week', nowMs, 'UTC');
    assert.equal(week.requestCount, 3);
    assert.equal(week.sessionCount, 2);
    assert.equal(week.totalTokens, 18000);

    // 5. Persistent disk cache written to usage-index-v1.json and preserved even if a fresh
    // store only reads This Chat and calls flush() on shutdown before ever loading global usage.
    store.flush();
    assert.equal(existsSync(join(dataDir, 'usage-index-v1.json')), true);

    const activeOnlyStore = createUsageStore({
      DatabaseSync,
      catalog,
      geminiDir: root,
      dataDir,
      timeZone: 'UTC',
    });
    activeOnlyStore.readCurrentUsage(parentId);
    activeOnlyStore.flush();

    const store2 = createUsageStore({
      DatabaseSync,
      catalog,
      geminiDir: root,
      dataDir,
      timeZone: 'UTC',
    });
    const todayReloaded = store2.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(todayReloaded.totalTokens, 13000);
    assert.equal(todayReloaded.requestCount, 2);
    const weekReloaded = store2.readGlobalUsage('week', nowMs, 'UTC');
    assert.equal(weekReloaded.totalTokens, 18000);
    assert.equal(weekReloaded.requestCount, 3);

    // 6. Non-blocking chunked cold build returns loading:true when dirty count exceeds threshold, then warms.
    const coldStore = createUsageStore({
      DatabaseSync,
      catalog,
      geminiDir: root,
      dataDir: join(root, 'cold-data'),
      timeZone: 'UTC',
      syncDirtyThreshold: 1,
      coldChunkSize: 2,
    });
    const firstCold = coldStore.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(firstCold.loading, true);
    await coldStore.waitForWarm();
    const afterCold = coldStore.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(afterCold.loading, false);
    assert.equal(afterCold.totalTokens, 13000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('main handlers support ETag short-circuit and Node sqlite unavailable guard', () => {
  const errHandlers = createHandlers({
    DatabaseSync: null,
    runtimeError: {
      code: 'NODE_SQLITE_UNAVAILABLE',
      nodeVersion: 'v20.20.2',
      execPath: '/usr/bin/node',
      required: '>=22.13.0',
    },
  });

  const cur = errHandlers.handleCurrent({});
  assert.equal(cur.runtimeError.code, 'NODE_SQLITE_UNAVAILABLE');
  const curUnchanged = errHandlers.handleCurrent({ etag: cur.etag });
  assert.deepEqual(curUnchanged, { unchanged: true, etag: cur.etag });

  const usg = errHandlers.handleUsage({ period: 'week' });
  assert.equal(usg.runtimeError.code, 'NODE_SQLITE_UNAVAILABLE');
  const usgUnchanged = errHandlers.handleUsage({ period: 'week', etag: usg.etag });
  assert.deepEqual(usgUnchanged, { unchanged: true, etag: usg.etag });
});

test('fileFingerprint ignores .db-shm and 0-byte .db-wal, reacting only to non-empty WAL or main DB changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cu-fp-'));
  try {
    const dbPath = join(dir, 'sample.db');
    writeFileSync(dbPath, Buffer.from('main-db'));
    const fpInitial = fileFingerprint(dbPath);
    assert.ok(fpInitial);

    // Creating .db-shm and a 0-byte .db-wal must not alter the fingerprint.
    writeFileSync(`${dbPath}-shm`, Buffer.alloc(32768));
    writeFileSync(`${dbPath}-wal`, Buffer.alloc(0));
    const fpAfterShmAndEmptyWal = fileFingerprint(dbPath);
    assert.equal(fpAfterShmAndEmptyWal.fingerprint, fpInitial.fingerprint);

    // Writing actual WAL frames (> 0 bytes) must update the fingerprint.
    writeFileSync(`${dbPath}-wal`, Buffer.from('wal-frame-bytes'));
    const fpAfterWalWrite = fileFingerprint(dbPath);
    assert.notEqual(fpAfterWalWrite.fingerprint, fpInitial.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-day conversation attributes Today usage by step_type=15 request timestamp rather than session creation time', () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-multiday-'));
  try {
    const appConvDir = join(root, 'antigravity', 'conversations');
    mkdirSync(appConvDir, { recursive: true });

    const convId = '12345678-1234-4123-8123-123456789abc';
    const yesterdayMs = Date.UTC(2026, 11, 5, 10, 0, 0);
    const todayReqMs = Date.UTC(2026, 11, 6, 7, 10, 0);
    const nowMs = Date.UTC(2026, 11, 6, 8, 0, 0);

    const db = createConvDb(join(appConvDir, `${convId}.db`));
    // Session created yesterday in trajectory_metadata_blob.
    db.exec('CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)');
    const tmb = fBytes(2, makeTimestampMsg(yesterdayMs));
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', tmb);

    const uYesterday = makeUsageMsg({ modelId: 1532, uncached: 1000, cached: 9000, out: 500, reqId: 'req-day1' });
    const uToday = makeUsageMsg({ modelId: 1532, uncached: 200, cached: 1800, out: 300, reqId: 'req-day2' });

    // gen_metadata carries slug/displayName without any timestamp (matching real Antigravity DBs).
    const genDay1 = concat(
      fBytes(1, concat(fVar(3, 1532), fBytes(4, uYesterday), fBytes(21, 'Gemini 4 Neon (High)'))),
      fBytes(3, fBytes(28, 'gemini-4-neon-high'))
    );
    const genDay2 = concat(
      fBytes(1, concat(fVar(3, 1532), fBytes(4, uToday), fBytes(21, 'Gemini 4 Neon (High)'))),
      fBytes(3, fBytes(28, 'gemini-4-neon-high'))
    );
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, genDay1, genDay1.length);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, genDay2, genDay2.length);

    // step_type = 15 carries per-request created_at timestamps in metadata field 1.
    const stepDay1 = concat(fBytes(1, makeTimestampMsg(yesterdayMs)), fBytes(9, uYesterday));
    const stepDay2 = concat(fBytes(1, makeTimestampMsg(todayReqMs)), fBytes(9, uToday));
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, stepDay1);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 15, 3, stepDay2);
    db.close();

    const dataDir = join(root, 'data');
    const catalog = new ModelCatalog({ dataDir, geminiDir: root });
    const store = createUsageStore({ DatabaseSync, catalog, geminiDir: root, dataDir, timeZone: 'UTC' });

    const today = store.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(today.loading, false);
    assert.equal(today.sessionCount, 1);
    assert.equal(today.requestCount, 1);
    assert.equal(today.totalTokens, 2300);
    assert.equal(today.models.length, 1);
    assert.equal(today.models[0].name, 'Gemini 4 Neon');

    // Full-lifetime This Chat still includes both days.
    const current = store.readCurrentUsage(convId).usage;
    assert.equal(current.requestCount, 2);
    assert.equal(current.totalTokens, 12800);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('merges XHigh and High thinking tiers into one base model family across This Chat and Today', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-xhigh-'));
  try {
    const appConvDir = join(root, 'antigravity', 'conversations');
    mkdirSync(appConvDir, { recursive: true });

    const convId = '22345678-1234-4123-8123-123456789abc';
    const req1Ms = Date.UTC(2026, 11, 6, 7, 10, 0);
    const req2Ms = Date.UTC(2026, 11, 6, 7, 45, 0);
    const nowMs = Date.UTC(2026, 11, 6, 8, 0, 0);

    const db = createConvDb(join(appConvDir, `${convId}.db`));
    const uHigh = makeUsageMsg({ modelId: 1532, uncached: 1000, cached: 9000, out: 500, reqId: 'req-high' });
    const uXHigh = makeUsageMsg({ modelId: 1535, uncached: 2000, cached: 2000, out: 1000, reqId: 'req-xhigh' });

    const stepHigh = concat(fBytes(1, makeTimestampMsg(req1Ms)), fBytes(9, uHigh));
    const stepXHigh = concat(fBytes(1, makeTimestampMsg(req2Ms)), fBytes(9, uXHigh));
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, stepHigh);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 15, 3, stepXHigh);
    db.close();

    const dataDir = join(root, 'data');
    const catalog = new ModelCatalog({
      dataDir,
      geminiDir: root,
      lsAddress: '127.0.0.1:43419',
      csrfToken: 'test-token',
      fetchModels: async () => ({
        response: {
          models: {
            'gemini-4-neon-high': {
              displayName: 'Gemini 4 Neon (High)',
              maxTokens: 1048576,
              model: 'MODEL_PLACEHOLDER_M532',
            },
            'gemini-4-neon-xhigh': {
              displayName: 'Gemini 4 Neon (XHigh)',
              maxTokens: 1048576,
              model: 'MODEL_PLACEHOLDER_M535',
            },
          },
        },
      }),
    });
    await catalog.refreshNow();

    const store = createUsageStore({ DatabaseSync, catalog, geminiDir: root, dataDir, timeZone: 'UTC' });

    const current = store.readCurrentUsage(convId).usage;
    assert.equal(current.requestCount, 2);
    assert.equal(current.totalTokens, 15500);
    assert.equal(current.models.length, 1);
    assert.equal(current.models[0].name, 'Gemini 4 Neon');
    assert.equal(current.models[0].tokens, 15500);
    assert.equal(current.models[0].share, 1);
    assert.equal(current.models[0].cacheHitRate, 0.7857);

    const today = store.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(today.models.length, 1);
    assert.equal(today.models[0].name, 'Gemini 4 Neon');
    assert.equal(today.models[0].tokens, 15500);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rolling window calculations normalize periods and align starts to minute boundaries', () => {
  assert.equal(normalizeUsagePeriod('24h'), '24h');
  assert.equal(normalizeUsagePeriod('7d'), '7d');
  assert.equal(normalizeUsagePeriod('30d'), '30d');
  assert.equal(normalizeUsagePeriod('week'), 'week');
  assert.equal(normalizeUsagePeriod('invalid'), 'today');
  assert.equal(normalizeUsagePeriod(undefined), 'today');

  const baseMinute = Date.UTC(2026, 11, 6, 2, 0, 0);
  const startAtSec0 = getUsageWindowStart('24h', baseMinute, 'UTC');
  const startAtSec59 = getUsageWindowStart('24h', baseMinute + 59_999, 'UTC');
  const startAtNextMin = getUsageWindowStart('24h', baseMinute + 60_000, 'UTC');

  assert.equal(startAtSec0, baseMinute - 24 * 60 * 60 * 1000);
  assert.equal(startAtSec59, startAtSec0);
  assert.equal(startAtNextMin, startAtSec0 + 60_000);
  assert.equal(getUsageWindowStart('7d', baseMinute + 15_000, 'UTC'), baseMinute - 7 * 86_400_000);
  assert.equal(getUsageWindowStart('30d', baseMinute + 15_000, 'UTC'), baseMinute - 30 * 86_400_000);
});

test('rolling periods aggregate cross-midnight requests and keep ETag stable within each minute', () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-rolling-'));
  try {
    const appConvDir = join(root, 'antigravity', 'conversations');
    mkdirSync(appConvDir, { recursive: true });

    const convId = '32345678-1234-4123-8123-123456789abc';
    const nowMs = Date.UTC(2026, 11, 6, 2, 0, 30); // 02:00:30 UTC
    const currentMinReqMs = Date.UTC(2026, 11, 6, 2, 0, 20); // inside current minute
    const yesterdayIn24hMs = Date.UTC(2026, 11, 5, 16, 0, 0); // 10h ago (yesterday UTC)
    const threeDaysAgoMs = Date.UTC(2026, 11, 3, 2, 0, 0); // inside 7d, outside 24h
    const fifteenDaysAgoMs = Date.UTC(2026, 10, 21, 2, 0, 0); // inside 30d, outside 7d
    const fortyDaysAgoMs = Date.UTC(2026, 9, 27, 2, 0, 0); // outside 30d

    const db = createConvDb(join(appConvDir, `${convId}.db`));
    const entries = [
      { idx: 1, ts: currentMinReqMs, uncached: 100, out: 50, reqId: 'r-now' },
      { idx: 2, ts: yesterdayIn24hMs, uncached: 200, out: 100, reqId: 'r-10h' },
      { idx: 3, ts: threeDaysAgoMs, uncached: 400, out: 100, reqId: 'r-3d' },
      { idx: 4, ts: fifteenDaysAgoMs, uncached: 800, out: 200, reqId: 'r-15d' },
      { idx: 5, ts: fortyDaysAgoMs, uncached: 1600, out: 400, reqId: 'r-40d' },
    ];
    for (const e of entries) {
      const usage = makeUsageMsg({ modelId: 1532, uncached: e.uncached, out: e.out, reqId: e.reqId });
      const step = concat(fBytes(1, makeTimestampMsg(e.ts)), fBytes(9, usage));
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        e.idx,
        15,
        3,
        step
      );
    }
    db.close();

    const dataDir = join(root, 'data');
    const catalog = new ModelCatalog({ dataDir, geminiDir: root });
    const store = createUsageStore({ DatabaseSync, catalog, geminiDir: root, dataDir, timeZone: 'UTC' });

    const today = store.readGlobalUsage('today', nowMs, 'UTC');
    assert.equal(today.requestCount, 1);
    assert.equal(today.totalTokens, 150);

    const h24 = store.readGlobalUsage('24h', nowMs, 'UTC');
    assert.equal(h24.period, '24h');
    assert.equal(h24.requestCount, 2);
    assert.equal(h24.totalTokens, 450);

    const d7 = store.readGlobalUsage('7d', nowMs, 'UTC');
    assert.equal(d7.requestCount, 3);
    assert.equal(d7.totalTokens, 950);

    const d30 = store.readGlobalUsage('30d', nowMs, 'UTC');
    assert.equal(d30.requestCount, 4);
    assert.equal(d30.totalTokens, 1950);

    // Within the same minute, ETag stays identical; crossing to the next minute updates ETag.
    const h24SameMinute = store.readGlobalUsage('24h', nowMs + 20_000, 'UTC');
    assert.equal(h24SameMinute.etag, h24.etag);

    const h24NextMinute = store.readGlobalUsage('24h', nowMs + 35_000, 'UTC');
    assert.notEqual(h24NextMinute.etag, h24.etag);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prefs store persists valid updates atomically and ignores invalid or corrupt data', () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-prefs-'));
  try {
    const dataDir = join(root, 'data');

    const store1 = createPrefsStore({ dataDir, geminiDir: root });
    assert.deepEqual(store1.get(), DEFAULT_PREFS);
    assert.equal(existsSync(join(dataDir, 'prefs.json')), false);

    const updated = store1.update({ windowMode: 'rolling', lastGlobalBucket: 'week' });
    assert.deepEqual(updated, {
      windowMode: 'rolling',
      lastGlobalBucket: 'week',
      breakdownExpanded: true,
    });
    assert.equal(existsSync(join(dataDir, 'prefs.json')), true);

    // Partial update preserves previous fields and rejects invalid values.
    const partial = store1.update({
      breakdownExpanded: false,
      windowMode: 'bogus',
      lastGlobalBucket: 'year',
    });
    assert.deepEqual(partial, {
      windowMode: 'rolling',
      lastGlobalBucket: 'week',
      breakdownExpanded: false,
    });

    // Reload from disk in a fresh store instance.
    const store2 = createPrefsStore({ dataDir, geminiDir: root });
    assert.deepEqual(store2.get(), partial);

    // Corrupt file falls back cleanly to defaults.
    writeFileSync(join(dataDir, 'prefs.json'), '{not-valid-json', 'utf-8');
    const store3 = createPrefsStore({ dataDir, geminiDir: root });
    assert.deepEqual(store3.get(), DEFAULT_PREFS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createHandlers serves rolling usage, persists prefs, and injects bootstrap prefs into index HTML', () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-handlers-prefs-'));
  try {
    const dataDir = join(root, 'data');
    const handlers = createHandlers({
      DatabaseSync,
      geminiDir: root,
      dataDir,
      timeZone: 'UTC',
    });

    const initialHtml = handlers.renderIndexHtml();
    assert.ok(
      initialHtml.includes(
        '<script>window.__CU_PREFS__={"windowMode":"calendar","lastGlobalBucket":"day","breakdownExpanded":true};</script>'
      )
    );
    assert.equal(initialHtml.includes('<!--__CU_PREFS__-->'), false);

    const nextPrefs = handlers.handleUpdatePrefs({
      windowMode: 'rolling',
      lastGlobalBucket: 'month',
      breakdownExpanded: false,
    });
    assert.deepEqual(nextPrefs, {
      windowMode: 'rolling',
      lastGlobalBucket: 'month',
      breakdownExpanded: false,
    });

    const updatedHtml = handlers.renderIndexHtml();
    assert.ok(
      updatedHtml.includes(
        '<script>window.__CU_PREFS__={"windowMode":"rolling","lastGlobalBucket":"month","breakdownExpanded":false};</script>'
      )
    );

    const nowMs = Date.UTC(2026, 11, 6, 8, 0, 15);
    const first = handlers.handleUsage({ period: '7d' }, nowMs);
    assert.equal(first.period, '7d');
    assert.equal(first.runtimeError, null);
    const unchanged = handlers.handleUsage({ period: '7d', etag: first.etag }, nowMs + 10_000);
    assert.equal(unchanged.unchanged, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
