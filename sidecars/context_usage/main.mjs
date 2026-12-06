import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContextReader } from './lib/context_reader.mjs';
import { getGeminiDir } from './lib/env.mjs';
import { isValidUuid, normalizeUsagePeriod } from './lib/format.mjs';
import { ModelCatalog } from './lib/model_catalog.mjs';
import { createPrefsStore } from './lib/prefs_store.mjs';
import { createUsageStore } from './lib/usage_store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'web');

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
const PREFS_INJECT_MARKER = '<!--__CU_PREFS__-->';
const MAX_PREFS_BODY_BYTES = 4096;

/**
 * Dynamically loads `node:sqlite` so older Node versions (< 22.13) can still start
 * the sidecar web server and display a diagnostic card instead of crash-looping.
 */
export async function loadSqlite() {
  try {
    const mod = await import('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      return { DatabaseSync: mod.DatabaseSync, runtimeError: null };
    }
  } catch {
    // Handled via structured runtimeError below.
  }
  return {
    DatabaseSync: null,
    runtimeError: {
      code: 'NODE_SQLITE_UNAVAILABLE',
      nodeVersion: process.version,
      execPath: process.execPath,
      required: '>=22.13.0',
    },
  };
}

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const fallbackPath = join(
      getGeminiDir(),
      'antigravity',
      'lib',
      'node_modules',
      'sidecar_sdk',
      'index.mjs'
    );
    if (existsSync(fallbackPath)) {
      return await import(pathToFileURL(fallbackPath).href);
    }
    return null;
  }
}

function readWebAsset(filename) {
  const filePath = join(WEB_DIR, filename);
  return readFileSync(filePath, 'utf-8');
}

function shortTag(prefix, parts) {
  const digest = createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
  return `${prefix}:${digest}`;
}

/**
 * Creates stateful API handlers for `/api/current` and `/api/usage`,
 * usable by `SidecarApp`, standalone local preview mode, and automated tests.
 */
export function createHandlers({
  DatabaseSync = null,
  runtimeError = null,
  geminiDir,
  dataDir,
  lsAddress,
  csrfToken,
  fetchModels,
  defaultConversationId = '',
  timeZone,
  coldChunkSize,
  syncDirtyThreshold,
} = {}) {
  const catalog = new ModelCatalog({
    dataDir,
    geminiDir,
    lsAddress,
    csrfToken,
    fetchModels,
  });
  const prefsStore = createPrefsStore({ dataDir, geminiDir });

  const contextReader = DatabaseSync
    ? createContextReader({ DatabaseSync, catalog, geminiDir })
    : null;
  const usageStore = DatabaseSync
    ? createUsageStore({
        DatabaseSync,
        catalog,
        geminiDir,
        dataDir,
        timeZone,
        coldChunkSize,
        syncDirtyThreshold,
      })
    : null;

  function handleCurrent(params = {}) {
    const prevEtag = typeof params.etag === 'string' ? params.etag : '';

    if (runtimeError || !contextReader || !usageStore) {
      const etag = `c:err:${runtimeError?.code || 'NODE_SQLITE_UNAVAILABLE'}`;
      if (prevEtag && prevEtag === etag) {
        return { unchanged: true, etag };
      }
      return {
        etag,
        runtimeError: runtimeError || {
          code: 'NODE_SQLITE_UNAVAILABLE',
          nodeVersion: process.version,
          execPath: process.execPath,
          required: '>=22.13.0',
        },
        hasConversation: false,
        conversationId: '',
        context: null,
        usage: null,
      };
    }

    catalog.triggerBackgroundRefresh();

    const rawConvId =
      typeof params.conversationId === 'string' && params.conversationId.trim() !== ''
        ? params.conversationId.trim()
        : defaultConversationId;
    const hasConversation = isValidUuid(rawConvId);
    const conversationId = hasConversation ? rawConvId : '';

    const ctxResult = contextReader.readContext(conversationId);
    const usageResult = usageStore.readCurrentUsage(conversationId);

    const etag = shortTag('c', [
      conversationId || 'none',
      ctxResult.fingerprint,
      usageResult.fingerprint,
      `v${catalog.version}`,
    ]);

    if (prevEtag && prevEtag === etag) {
      return { unchanged: true, etag };
    }

    return {
      etag,
      runtimeError: null,
      hasConversation,
      conversationId,
      context: ctxResult.context,
      usage: usageResult.usage,
    };
  }

  function handleUsage(params = {}, nowMs = Date.now()) {
    const period = normalizeUsagePeriod(params.period);
    const prevEtag = typeof params.etag === 'string' ? params.etag : '';

    if (runtimeError || !usageStore) {
      const etag = `u:${period}:err:${runtimeError?.code || 'NODE_SQLITE_UNAVAILABLE'}`;
      if (prevEtag && prevEtag === etag) {
        return { unchanged: true, etag };
      }
      return {
        etag,
        runtimeError: runtimeError || {
          code: 'NODE_SQLITE_UNAVAILABLE',
          nodeVersion: process.version,
          execPath: process.execPath,
          required: '>=22.13.0',
        },
        period,
        loading: false,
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

    catalog.triggerBackgroundRefresh(nowMs);
    const result = usageStore.readGlobalUsage(period, nowMs);

    if (prevEtag && prevEtag === result.etag) {
      return { unchanged: true, etag: result.etag };
    }

    return {
      ...result,
      runtimeError: null,
    };
  }

  function getPrefs() {
    return prefsStore.get();
  }

  function handleUpdatePrefs(patch = {}) {
    return prefsStore.update(patch);
  }

  function renderIndexHtml() {
    const html = readWebAsset('index.html');
    const bootstrapScript = `<script>window.__CU_PREFS__=${JSON.stringify(prefsStore.get())};</script>`;
    return html.replace(PREFS_INJECT_MARKER, bootstrapScript);
  }

  function flush() {
    usageStore?.flush();
  }

  return {
    handleCurrent,
    handleUsage,
    getPrefs,
    handleUpdatePrefs,
    renderIndexHtml,
    catalog,
    usageStore,
    flush,
  };
}

function buildStandalonePreloadJs() {
  return [
    'window.sidecar = window.sidecar || {',
    '  get conversationId() {',
    '    return new URLSearchParams(window.location.search).get("conversationId") || "";',
    '  },',
    '  fetch(url, init) { return window.fetch(url, init); },',
    '};',
  ].join('\n');
}

function startStandaloneServer(port, handlers) {
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (req.method === 'POST' && url.pathname === '/api/prefs') {
        let body = '';
        let exceeded = false;
        req.on('data', (chunk) => {
          if (exceeded) return;
          body += chunk;
          if (Buffer.byteLength(body, 'utf-8') > MAX_PREFS_BODY_BYTES) {
            exceeded = true;
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
            res.end(JSON.stringify({ error: 'Payload Too Large' }));
            req.destroy();
          }
        });
        req.on('end', () => {
          if (exceeded) return;
          try {
            const parsed = body.trim() ? JSON.parse(body) : {};
            const payload = handlers.handleUpdatePrefs(parsed);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
            res.end(JSON.stringify(payload));
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
          }
        });
        return;
      }

      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(handlers.renderIndexHtml());
        return;
      }
      if (url.pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(readWebAsset('styles.css'));
        return;
      }
      if (url.pathname === '/app.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          ...NO_STORE_HEADERS,
        });
        res.end(readWebAsset('app.js'));
        return;
      }
      if (url.pathname === '/preload.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          ...NO_STORE_HEADERS,
        });
        res.end(buildStandalonePreloadJs());
        return;
      }
      if (url.pathname === '/api/current') {
        const params = Object.fromEntries(url.searchParams.entries());
        const payload = handlers.handleCurrent(params);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url.pathname === '/api/usage') {
        const params = Object.fromEntries(url.searchParams.entries());
        const payload = handlers.handleUsage(params);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE_HEADERS });
      res.end('Not Found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(JSON.stringify({ error: err?.message || 'Internal Server Error' }));
    }
  });

  return new Promise((resolveListen) => {
    server.listen(port, '127.0.0.1', () => {
      console.log(`[context-usage] standalone listening on 127.0.0.1:${server.address().port}`);
      resolveListen(server);
    });
  });
}

async function main() {
  const { DatabaseSync, runtimeError } = await loadSqlite();
  const hasHostSidecarEnv = Boolean(
    process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN &&
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
  );

  let sdk = null;
  if (hasHostSidecarEnv) {
    sdk = await loadSidecarSdk();
  }

  if (hasHostSidecarEnv && sdk?.SidecarApp && sdk?.Response) {
    const { SidecarApp, Response } = sdk;
    const app = new SidecarApp();
    const handlers = createHandlers({
      DatabaseSync,
      runtimeError,
      defaultConversationId: app.config?.conversationId || '',
    });

    handlers.catalog.triggerBackgroundRefresh();

    app.page(
      '/',
      () =>
        new Response(handlers.renderIndexHtml(), {
          contentType: 'text/html; charset=utf-8',
          headers: NO_STORE_HEADERS,
        })
    );
    app.page(
      '/styles.css',
      () =>
        new Response(readWebAsset('styles.css'), {
          contentType: 'text/css; charset=utf-8',
          headers: NO_STORE_HEADERS,
        })
    );
    app.page(
      '/app.js',
      () =>
        new Response(readWebAsset('app.js'), {
          contentType: 'application/javascript; charset=utf-8',
          headers: NO_STORE_HEADERS,
        })
    );

    app.api(
      '/api/current',
      (data) =>
        new Response(JSON.stringify(handlers.handleCurrent(data)), {
          contentType: 'application/json; charset=utf-8',
          headers: NO_STORE_HEADERS,
        }),
      'GET'
    );

    app.api(
      '/api/usage',
      (data) =>
        new Response(JSON.stringify(handlers.handleUsage(data)), {
          contentType: 'application/json; charset=utf-8',
          headers: NO_STORE_HEADERS,
        }),
      'GET'
    );

    app.api(
      '/api/prefs',
      (data) =>
        new Response(JSON.stringify(handlers.handleUpdatePrefs(data)), {
          contentType: 'application/json; charset=utf-8',
          headers: NO_STORE_HEADERS,
        }),
      'POST'
    );

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      handlers.flush();
      app.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await app.run();
    return;
  }

  // Standalone local test/dev HTTP mode when launched without full Antigravity host env.
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
  const handlers = createHandlers({
    DatabaseSync,
    runtimeError,
    defaultConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  });
  handlers.catalog.triggerBackgroundRefresh();

  const server = await startStandaloneServer(port, handlers);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    handlers.flush();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[context-usage] fatal startup error:', err);
    process.exit(1);
  });
}
