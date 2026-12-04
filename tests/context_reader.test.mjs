import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createContextReader } from '../sidecars/context_usage/lib/context_reader.mjs';
import { ModelCatalog } from '../sidecars/context_usage/lib/model_catalog.mjs';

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

function tokenChild(name, tokens) {
  return concat(fBytes(1, name), fVar(3, tokens));
}

function tokenGroup(type, tokens, children = []) {
  return concat(
    fVar(2, type),
    fVar(4, tokens),
    ...children.map((c) => fBytes(5, c))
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

test('reads steady-state 6 buckets, extracts System Prompt extensions, preserves CHECKPOINT, and maps unknown uppercase steps to tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-ctx-'));
  const convId = '11111111-1111-4111-8111-111111111111';
  try {
    const convDir = join(root, 'antigravity', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${convId}.db`);

    const db = createConvDb(dbPath);
    const sysGroup = tokenGroup(1, 20000, [
      tokenChild('user_rules', 3000),
      tokenChild('featured_plugins', 2000),
      tokenChild('mcp_servers', 1500),
      tokenChild('skills', 1000),
      tokenChild('subagents', 500),
      tokenChild('flows', 200),
    ]);
    const toolsGroup = tokenGroup(2, 4000);
    const rulesGroup = tokenGroup(3, 800);
    const chatGroup = tokenGroup(7, 50000, [
      tokenChild('0: USER_INPUT', 3000),
      tokenChild('1: PLANNER_RESPONSE', 12000),
      tokenChild('2: GENERIC', 20000),
      tokenChild('3: FUTURE_BRAND_NEW_TOOL', 7000),
      tokenChild('4: CHECKPOINT', 6500),
      tokenChild('5: SYSTEM_MESSAGE', 1500),
    ]);

    const breakdown = concat(
      fBytes(1, sysGroup),
      fBytes(1, toolsGroup),
      fBytes(1, rulesGroup),
      fBytes(1, chatGroup)
    );
    const cwm = concat(fBytes(3, breakdown), fVar(4, 512000));
    const chatStart = concat(fVar(2, -1), fBytes(10, cwm));
    const usage = concat(fVar(1, 1532), fVar(2, 5000), fVar(5, 70000));
    const chat = concat(
      fVar(3, 1532),
      fBytes(4, usage),
      fBytes(9, chatStart),
      fBytes(19, 'gemini-4-neon'),
      fBytes(21, 'Gemini 4 Neon (High)')
    );
    const planner = fBytes(28, 'gemini-4-neon-high');
    const gen = concat(fBytes(1, chat), fBytes(3, planner));

    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, gen, gen.length);
    // Insert a done planner response without step_payload to verify steady-state never requires step_payload.
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(1, 15, 3);
    db.close();

    const catalog = new ModelCatalog({
      dataDir: join(root, 'data'),
      geminiDir: root,
      lsAddress: '127.0.0.1:43419',
      csrfToken: 'tok',
      fetchModels: async () => ({
        response: {
          models: {
            'gemini-4-neon-high': {
              displayName: 'Gemini 4 Neon (High)',
              maxTokens: 1048576,
              model: 'MODEL_PLACEHOLDER_M532',
            },
          },
        },
      }),
    });
    await catalog.refreshNow();

    const reader = createContextReader({ DatabaseSync, catalog, geminiDir: root });
    const { context } = reader.readContext(convId);

    assert.equal(context.state, 'ready');
    assert.equal(context.model, 'Gemini 4 Neon (High)');
    assert.equal(context.limitTokens, 1048576);
    assert.equal(context.limitSource, 'native');
    assert.equal(context.estimated, null);

    const byId = Object.fromEntries(context.buckets.map((b) => [b.id, b.tokens]));
    // System = (20000 - 8200 extracted) + 4000 tools + 1500 SYSTEM_MESSAGE = 17300
    assert.equal(byId.system, 17300);
    // Extensions = 3000 + 2000 + 1500 + 1000 + 500 + 200 + 800 = 9000
    assert.equal(byId.extensions, 9000);
    assert.equal(byId.user, 3000);
    assert.equal(byId.agent, 12000);
    assert.equal(byId.tools, 27000);
    assert.equal(byId.compaction, 6500);
    assert.equal(context.usedTokens, 74800);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('estimates tokens before first generation and after unsettled compaction checkpoint', () => {
  const root = mkdtempSync(join(tmpdir(), 'cu-ctx-est-'));
  const preGenId = '22222222-2222-4222-8222-222222222222';
  const compactId = '33333333-3333-4333-8333-333333333333';
  try {
    const convDir = join(root, 'antigravity', 'conversations');
    mkdirSync(convDir, { recursive: true });

    // Case 1: Pre-generation DB (steps only, no gen_metadata).
    const preDb = createConvDb(join(convDir, `${preGenId}.db`));
    const userStepPayload = fBytes(19, fBytes(2, 'a'.repeat(400))); // 400 bytes -> 100 tokens
    const toolMd = fVar(23, 250); // tool_call_output_tokens = 250
    preDb
      .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(0, 14, 3, null, userStepPayload);
    preDb
      .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(1, 21, 3, toolMd, null);
    preDb.close();

    // Case 2: Post-compaction DB (active_checkpoint = -1 in gen_metadata, newer DONE CHECKPOINT at idx 5).
    const cmpDb = createConvDb(join(convDir, `${compactId}.db`));
    const breakdown = concat(
      fBytes(1, tokenGroup(1, 10000)),
      fBytes(1, tokenGroup(7, 90000, [tokenChild('0: USER_INPUT', 90000)]))
    );
    const cwm = concat(fBytes(3, breakdown), fVar(4, 256000));
    const chatStart = concat(fVar(2, -1), fBytes(10, cwm));
    const chat = concat(fBytes(9, chatStart), fBytes(21, 'Test Model (High)'));
    const gen = concat(fBytes(1, chat), fBytes(3, fBytes(28, 'test-model-high')));
    cmpDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, gen, gen.length);

    // Checkpoint step with retry_infos response_tokens = 4200 and checkpoint index = 0 (> -1).
    const ckUsage = concat(fVar(3, 5000), fVar(9, 800), fVar(10, 4200));
    const ckMd = fBytes(28, fBytes(2, ckUsage));
    const ckPayload = fBytes(30, fVar(1, 0));
    cmpDb
      .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(5, 23, 3, ckMd, ckPayload);
    // A new user message after checkpoint.
    cmpDb
      .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(6, 14, 3, null, fBytes(19, fBytes(2, 'b'.repeat(800)))); // 200 tokens
    cmpDb.close();

    const catalog = new ModelCatalog({ dataDir: join(root, 'data'), geminiDir: root });
    const reader = createContextReader({ DatabaseSync, catalog, geminiDir: root });

    const pre = reader.readContext(preGenId).context;
    assert.equal(pre.state, 'ready');
    assert.equal(pre.estimated, 'awaiting_generation');
    assert.equal(pre.buckets.find((b) => b.id === 'user').tokens, 100);
    assert.equal(pre.buckets.find((b) => b.id === 'tools').tokens, 250);
    assert.equal(pre.usedTokens, 350);

    const post = reader.readContext(compactId).context;
    assert.equal(post.state, 'ready');
    assert.equal(post.estimated, 'post_compaction');
    assert.equal(post.limitTokens, 256000);
    assert.equal(post.limitSource, 'budget');
    // Old 90000 user tokens cleared; system (10000) + compaction (4200) + post-checkpoint user (200) = 14400.
    assert.equal(post.buckets.find((b) => b.id === 'system').tokens, 10000);
    assert.equal(post.buckets.find((b) => b.id === 'compaction').tokens, 4200);
    assert.equal(post.buckets.find((b) => b.id === 'user').tokens, 200);
    assert.equal(post.usedTokens, 14400);

    // Invalid UUID and missing DB handling.
    assert.equal(reader.readContext('../bad').context.state, 'no_conversation');
    assert.equal(
      reader.readContext('44444444-4444-4444-8444-444444444444').context.state,
      'empty'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
