import { fileFingerprint, resolveConversationDbPath } from './env.mjs';
import { isValidUuid, roundTo } from './format.mjs';
import {
  bytesAt,
  decodeFields,
  hasField,
  int32At,
  nested,
  nestedList,
  textAt,
  toBytes,
  uintAt,
} from './proto.mjs';

const STEP_TYPE_USER_INPUT = 14;
const STEP_TYPE_PLANNER_RESPONSE = 15;
const STEP_TYPE_CHECKPOINT = 23;
const STEP_TYPE_SYSTEM_SET = new Set([0, 1, 2, 101]);
const STATUS_DONE = 3;

// CortexStep oneof payload field numbers used only in pre-generation or post-compaction fallbacks.
const PAYLOAD_USER_INPUT = 19;
const PAYLOAD_PLANNER_RESPONSE = 20;
const PAYLOAD_CHECKPOINT = 30;

// TopLevelTokenGroup.type values.
const TOKEN_UNSPECIFIED = 0;
const TOKEN_SYSTEM_PROMPT = 1;
const TOKEN_TOOLS = 2;
const TOKEN_CHAT_MESSAGES = 7;
const EXTENSION_GROUP_TYPES = new Set([3, 4, 5, 6, 8, 9, 10]);

// Named child sections embedded inside System Prompt that belong to Rules & Extensions.
const SYSTEM_PROMPT_EXTENSION_CHILDREN = new Set([
  'user_rules',
  'rules',
  'skills',
  'subagents',
  'featured_plugins',
  'plugins',
  'mcp_servers',
  'mcp_tools',
  'flows',
  'workflows',
]);

const SYSTEM_CHAT_SUFFIXES = new Set(['SYSTEM_MESSAGE', 'UNSPECIFIED', 'FINISH', 'DUMMY']);
const STEP_INDEX_RE = /^[+-]?\d+$/;
const UPPERCASE_STEP_RE = /^[A-Z][A-Z0-9_]+$/;

const BUCKET_DEFS = [
  { id: 'system', label: 'System & Tools' },
  { id: 'extensions', label: 'Rules & Extensions' },
  { id: 'user', label: 'User' },
  { id: 'agent', label: 'Agent' },
  { id: 'tools', label: 'Tool Calls' },
  { id: 'compaction', label: 'Compaction' },
];

function emptyTotals() {
  return {
    system: 0,
    extensions: 0,
    user: 0,
    agent: 0,
    tools: 0,
    compaction: 0,
  };
}

function buildBuckets(totals, usedTokens) {
  return BUCKET_DEFS.map(({ id, label }) => {
    const tokens = Math.max(0, Math.trunc(totals[id] || 0));
    const percent = usedTokens > 0 ? roundTo((tokens / usedTokens) * 100, 1) : 0;
    return { id, label, tokens, percent };
  });
}

function makeEmptyContext(state) {
  return {
    state,
    model: '',
    usedTokens: 0,
    limitTokens: 0,
    limitSource: null,
    percent: 0,
    estimated: null,
    buckets: buildBuckets(emptyTotals(), 0),
  };
}

function div4(byteLength) {
  return byteLength > 0 ? Math.max(1, Math.trunc(byteLength / 4)) : 0;
}

function estimateStepTokens(stepRow) {
  const payloadBytes = toBytes(stepRow.step_payload);
  const metadataBytes = toBytes(stepRow.metadata);
  const pb = payloadBytes ? decodeFields(payloadBytes) : null;
  const md = (pb ? nested(pb, 5) : null) || (metadataBytes ? decodeFields(metadataBytes) : null);

  const usage = nested(md, 9);
  if (usage) {
    const out = uintAt(usage, 3, 0);
    if (out > 0) return out;
  }

  const userPayload = nested(pb, PAYLOAD_USER_INPUT);
  if (userPayload) {
    return div4(bytesAt(userPayload, 2)?.length || 0);
  }

  const plannerPayload = nested(pb, PAYLOAD_PLANNER_RESPONSE);
  if (plannerPayload) {
    return div4(bytesAt(plannerPayload, 1)?.length || 0);
  }

  const toolOut = int32At(md, 23, 0);
  if (toolOut > 0) return toolOut;

  const toolCall = nested(md, 4);
  return div4(bytesAt(toolCall, 3)?.length || 0);
}

function estimateCheckpointTokens(stepRow) {
  const payloadBytes = toBytes(stepRow.step_payload);
  const metadataBytes = toBytes(stepRow.metadata);
  const pb = payloadBytes ? decodeFields(payloadBytes) : null;
  const md = (pb ? nested(pb, 5) : null) || (metadataBytes ? decodeFields(metadataBytes) : null);

  const retries = nestedList(md, 28);
  for (let i = retries.length - 1; i >= 0; i--) {
    const usage = nested(retries[i], 2);
    if (!usage) continue;
    const responseTokens = uintAt(usage, 10, 0);
    if (responseTokens > 0) return responseTokens;
    const out = uintAt(usage, 3, 0);
    const thinking = uintAt(usage, 9, 0);
    if (out > thinking) return out - thinking;
  }

  const ck = nested(pb, PAYLOAD_CHECKPOINT);
  if (!ck) return 0;
  const totalBytes =
    (bytesAt(ck, 4)?.length || 0) +
    (bytesAt(ck, 5)?.length || 0) +
    (bytesAt(ck, 6)?.length || 0);
  return Math.trunc(totalBytes / 4);
}

function extractStepModelHint(stepRows) {
  for (let i = stepRows.length - 1; i >= 0; i--) {
    const metadataBytes = toBytes(stepRows[i].metadata);
    if (!metadataBytes) continue;
    const md = decodeFields(metadataBytes);
    const modelMsg = nested(md, 24);
    const usage = nested(md, 9);
    const slug = textAt(modelMsg, 12);
    const displayName = textAt(modelMsg, 8);
    const modelId = uintAt(modelMsg, 1) || uintAt(usage, 1);
    if (slug || displayName || modelId) {
      return { slug, displayName, responseModel: '', modelId };
    }
  }
  return { slug: '', displayName: '', responseModel: '', modelId: 0 };
}

function bucketForStepType(stepType) {
  if (stepType === STEP_TYPE_USER_INPUT) return 'user';
  if (stepType === STEP_TYPE_PLANNER_RESPONSE) return 'agent';
  if (stepType === STEP_TYPE_CHECKPOINT) return 'compaction';
  if (STEP_TYPE_SYSTEM_SET.has(stepType)) return 'system';
  return 'tools';
}

function parseChatItems(items) {
  if (!items || items.length === 0) return null;
  const out = { user: 0, agent: 0, tools: 0, compaction: 0, system: 0 };
  for (const item of items) {
    const rawName = textAt(item, 1);
    const sepIdx = rawName.indexOf(': ');
    if (sepIdx <= 0) return null;
    const left = rawName.slice(0, sepIdx);
    const right = rawName.slice(sepIdx + 2);
    if (!STEP_INDEX_RE.test(left) || !UPPERCASE_STEP_RE.test(right)) {
      return null;
    }
    const tok = Math.max(0, int32At(item, 3, 0));
    if (right === 'USER_INPUT') {
      out.user += tok;
    } else if (right === 'PLANNER_RESPONSE') {
      out.agent += tok;
    } else if (right === 'CHECKPOINT') {
      out.compaction += tok;
    } else if (SYSTEM_CHAT_SUFFIXES.has(right)) {
      out.system += tok;
    } else {
      // Treat any other uppercase CortexStepType (including future additions) as Tool Calls.
      out.tools += tok;
    }
  }
  return out;
}

/**
 * Inspects the raw SQLite state of a single conversation DB without coupling to model catalog resolution.
 */
function readRawContextFromDb(DatabaseSync, dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  try {
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Set(tableRows.map((r) => r.name));
    const hasGenTable = tables.has('gen_metadata');
    const hasStepsTable = tables.has('steps');

    const latestGenRow = hasGenTable
      ? db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get()
      : null;

    if (!latestGenRow || !toBytes(latestGenRow.data)) {
      if (!hasStepsTable) {
        return { state: 'empty' };
      }
      const stepRows = db
        .prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx')
        .all();
      if (stepRows.length === 0) {
        return { state: 'empty' };
      }

      const totals = emptyTotals();
      for (const row of stepRows) {
        const st = Number(row.step_type || 0);
        if (st === STEP_TYPE_CHECKPOINT) {
          totals.compaction += estimateCheckpointTokens(row);
        } else {
          totals[bucketForStepType(st)] += estimateStepTokens(row);
        }
      }
      return {
        state: 'ready',
        estimated: 'awaiting_generation',
        modelInfo: extractStepModelHint(stepRows),
        cwmMaxTokens: 0,
        totals,
      };
    }

    const gen = decodeFields(toBytes(latestGenRow.data));
    const chat = nested(gen, 1);
    const planner = nested(gen, 3);
    const usage = nested(chat, 4);
    const chatStart = nested(chat, 9);
    const cwm = nested(chatStart, 10);
    const breakdown = nested(cwm, 3);

    const slug = textAt(planner, 28);
    const responseModel = textAt(chat, 19);
    const displayName = textAt(chat, 21);
    const modelId = uintAt(chat, 3, 0) || uintAt(usage, 1, 0);
    const activeCheckpoint = chatStart ? int32At(chatStart, 2, -1) : -1;
    const cwmMaxTokens = cwm ? Math.max(0, int32At(cwm, 4, 0)) : 0;
    const modelInfo = { slug, displayName, responseModel, modelId };

    // Light metadata-only tail check for an unsettled compaction checkpoint.
    let newerCheckpointStep = null;
    let postCheckpointSteps = [];
    if (hasStepsTable) {
      const tailRows = db
        .prepare('SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 32')
        .all();
      let candidateIdx = null;
      for (const row of tailRows) {
        const st = Number(row.step_type || 0);
        const status = Number(row.status || 0);
        if (st === STEP_TYPE_PLANNER_RESPONSE && status === STATUS_DONE) {
          // A completed planner response after any checkpoint means gen_metadata is current.
          break;
        }
        if (st === STEP_TYPE_CHECKPOINT && status === STATUS_DONE) {
          candidateIdx = Number(row.idx);
          break;
        }
      }

      if (candidateIdx !== null) {
        const afterRows = db
          .prepare(
            'SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE idx >= ? ORDER BY idx'
          )
          .all(candidateIdx);
        if (afterRows.length > 0) {
          const ckRow = afterRows[0];
          const ckPayloadBytes = toBytes(ckRow.step_payload);
          const ckPb = ckPayloadBytes ? decodeFields(ckPayloadBytes) : null;
          const ckMsg = nested(ckPb, PAYLOAD_CHECKPOINT);
          const ckIndex = ckMsg && hasField(ckMsg, 1) ? int32At(ckMsg, 1, candidateIdx) : candidateIdx;
          if (ckIndex > activeCheckpoint) {
            newerCheckpointStep = ckRow;
            postCheckpointSteps = afterRows.slice(1);
          }
        }
      }
    }

    const totals = emptyTotals();
    let chatTok = 0;
    let chatItems = [];
    let seenPrompt = false;
    let seenTools = false;

    if (breakdown) {
      for (const group of nestedList(breakdown, 1)) {
        const gtype = uintAt(group, 2, 0);
        const gtok = Math.max(0, int32At(group, 4, 0));
        if (gtype === TOKEN_SYSTEM_PROMPT) {
          let extracted = 0;
          for (const child of nestedList(group, 5)) {
            const cname = textAt(child, 1);
            const ctok = Math.max(0, int32At(child, 3, 0));
            if (SYSTEM_PROMPT_EXTENSION_CHILDREN.has(cname)) {
              totals.extensions += ctok;
              extracted += ctok;
            }
          }
          totals.system += Math.max(0, gtok - extracted);
          seenPrompt = true;
        } else if (gtype === TOKEN_TOOLS) {
          totals.system += gtok;
          seenTools = true;
        } else if (gtype === TOKEN_UNSPECIFIED) {
          totals.system += gtok;
        } else if (EXTENSION_GROUP_TYPES.has(gtype)) {
          totals.extensions += gtok;
        } else if (gtype === TOKEN_CHAT_MESSAGES) {
          chatTok = gtok;
          chatItems = nestedList(group, 5);
        }
      }

      if (!seenPrompt && !seenTools && chatTok > 0) {
        const apiInput = uintAt(usage, 2, 0) + uintAt(usage, 5, 0);
        if (apiInput > chatTok) {
          totals.system += apiInput - chatTok;
        }
      }
    }

    if (newerCheckpointStep) {
      totals.compaction += estimateCheckpointTokens(newerCheckpointStep);
      for (const row of postCheckpointSteps) {
        const st = Number(row.step_type || 0);
        if (st === STEP_TYPE_CHECKPOINT) {
          totals.compaction += estimateCheckpointTokens(row);
        } else {
          totals[bucketForStepType(st)] += estimateStepTokens(row);
        }
      }
      return {
        state: 'ready',
        estimated: 'post_compaction',
        modelInfo,
        cwmMaxTokens,
        totals,
      };
    }

    if (breakdown && chatTok > 0) {
      const parsed = parseChatItems(chatItems);
      if (parsed) {
        totals.user += parsed.user;
        totals.agent += parsed.agent;
        totals.tools += parsed.tools;
        totals.compaction += parsed.compaction;
        totals.system += parsed.system;
      } else if (hasStepsTable) {
        const startIdx = activeCheckpoint >= 0 ? activeCheckpoint : 0;
        const stepRows = db
          .prepare(
            'SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE idx >= ? ORDER BY idx'
          )
          .all(startIdx);
        const est = { user: 0, agent: 0, tools: 0, compaction: 0 };
        for (const row of stepRows) {
          const st = Number(row.step_type || 0);
          const b = bucketForStepType(st);
          if (b === 'system') continue;
          est[b] += st === STEP_TYPE_CHECKPOINT ? estimateCheckpointTokens(row) : estimateStepTokens(row);
        }
        const estSum = est.user + est.agent + est.tools + est.compaction;
        if (estSum > 0) {
          const factor = chatTok / estSum;
          totals.user += Math.trunc(est.user * factor);
          totals.agent += Math.trunc(est.agent * factor);
          totals.tools += Math.trunc(est.tools * factor);
          totals.compaction += Math.trunc(est.compaction * factor);
        } else {
          totals.agent += chatTok;
        }
      } else {
        totals.agent += chatTok;
      }
    } else if (!breakdown && hasStepsTable) {
      const stepRows = db
        .prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx')
        .all();
      for (const row of stepRows) {
        const st = Number(row.step_type || 0);
        if (st === STEP_TYPE_CHECKPOINT) {
          totals.compaction += estimateCheckpointTokens(row);
        } else {
          totals[bucketForStepType(st)] += estimateStepTokens(row);
        }
      }
      return {
        state: 'ready',
        estimated: 'awaiting_generation',
        modelInfo,
        cwmMaxTokens,
        totals,
      };
    }

    return {
      state: 'ready',
      estimated: null,
      modelInfo,
      cwmMaxTokens,
      totals,
    };
  } finally {
    db.close();
  }
}

/**
 * Creates a fingerprint-cached reader for single-conversation context usage.
 */
export function createContextReader({ DatabaseSync, catalog, geminiDir }) {
  const rawCache = new Map(); // dbPath -> { fingerprint, raw }

  function readContext(conversationId) {
    if (!isValidUuid(conversationId)) {
      return {
        fingerprint: 'none',
        context: makeEmptyContext('no_conversation'),
      };
    }

    const located = resolveConversationDbPath(conversationId, geminiDir);
    if (!located) {
      return {
        fingerprint: 'missing',
        context: makeEmptyContext('empty'),
      };
    }

    const fp = fileFingerprint(located.dbPath);
    if (!fp) {
      return {
        fingerprint: 'missing',
        context: makeEmptyContext('empty'),
      };
    }

    let cached = rawCache.get(located.dbPath);
    let effectiveFp = fp.fingerprint;
    if (!cached || cached.fingerprint !== fp.fingerprint) {
      let raw;
      try {
        raw = readRawContextFromDb(DatabaseSync, located.dbPath);
      } catch {
        // Keep last-good cached data and its original fingerprint so the next poll retries cleanly.
        if (cached) {
          raw = null;
          effectiveFp = cached.fingerprint;
        } else {
          return {
            fingerprint: `err:${fp.fingerprint}`,
            context: makeEmptyContext('empty'),
          };
        }
      }
      if (raw) {
        if (rawCache.size > 64) rawCache.clear();
        cached = { fingerprint: fp.fingerprint, raw };
        rawCache.set(located.dbPath, cached);
      }
    }

    const raw = cached.raw;
    if (raw.state !== 'ready') {
      return {
        fingerprint: effectiveFp,
        context: makeEmptyContext(raw.state),
      };
    }

    catalog.learnFromMetadata(raw.modelInfo);
    const model = catalog.resolveDisplayName(raw.modelInfo);
    const { limitTokens, limitSource } = catalog.resolveContextLimit({
      ...raw.modelInfo,
      cwmMaxTokens: raw.cwmMaxTokens,
    });

    const totals = raw.totals;
    const usedTokens =
      totals.system +
      totals.extensions +
      totals.user +
      totals.agent +
      totals.tools +
      totals.compaction;
    const percent = limitTokens > 0 ? roundTo((usedTokens / limitTokens) * 100, 2) : 0;

    return {
      fingerprint: effectiveFp,
      context: {
        state: 'ready',
        model,
        usedTokens,
        limitTokens,
        limitSource,
        percent,
        estimated: raw.estimated,
        buckets: buildBuckets(totals, usedTokens),
      },
    };
  }

  return { readContext };
}
