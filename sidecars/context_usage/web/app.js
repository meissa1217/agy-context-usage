(function () {
  'use strict';

  const POLL_INTERVAL_MS = 2000;
  const LOADING_RETRY_MS = 600;
  const FOCUS_COOLDOWN_MS = 400;
  const PREFS_STORAGE_KEY = 'cu.prefs';
  const LEGACY_BREAKDOWN_STORAGE_KEY = 'cu.breakdownExpanded';
  const DEFAULT_PREFS = {
    windowMode: 'calendar',
    lastGlobalBucket: 'day',
    breakdownExpanded: true,
  };
  const WINDOW_CONFIG = {
    calendar: {
      day: { period: 'today', full: 'Today', short: 'Day', title: 'Today · Since 00:00' },
      week: { period: 'week', full: 'Week', short: 'Wk', title: 'This Week · Since Mon 00:00' },
      month: { period: 'month', full: 'Month', short: 'Mo', title: 'This Month · Since 1st 00:00' },
    },
    rolling: {
      day: { period: '24h', full: '24h', short: '24h', title: 'Rolling 24h · Past 24 hours' },
      week: { period: '7d', full: '7d', short: '7d', title: 'Rolling 7d · Past 7 days' },
      month: { period: '30d', full: '30d', short: '30d', title: 'Rolling 30d · Past 30 days' },
    },
  };
  const FIXED_BUCKETS = [
    { id: 'system', label: 'System & Tools' },
    { id: 'extensions', label: 'Rules & Extensions' },
    { id: 'user', label: 'User' },
    { id: 'agent', label: 'Agent' },
    { id: 'tools', label: 'Tool Calls' },
    { id: 'compaction', label: 'Compaction' },
  ];

  // ---------- Host Theme Detection ----------

  // Probe the resolved host --background color rather than relying solely on
  // prefers-color-scheme, since Antigravity themes can differ from OS polarity.
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText =
      'position:absolute;visibility:hidden;pointer-events:none;color:var(--background, var(--cu-fallback-bg))';
    document.documentElement.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();

    const nums = (computed.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;

    let lum;
    if (computed.startsWith('oklch(') || computed.startsWith('oklab(')) {
      const isPct = /^okl(?:ch|ab)\(\s*[\d.]+%/.test(computed);
      lum = isPct ? nums[0] / 100 : nums[0];
    } else if (computed.startsWith('lch(') || computed.startsWith('lab(')) {
      lum = nums[0] / 100;
    } else {
      const scale = computed.startsWith('color(') ? 1 : 255;
      const r = nums[0] / scale;
      const g = nums[1] / scale;
      const b = nums[2] / scale;
      lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
    if (document.documentElement.style.colorScheme !== theme) {
      document.documentElement.style.colorScheme = theme;
    }
  }

  syncScheme();
  requestAnimationFrame(syncScheme);
  window.addEventListener('load', syncScheme);
  window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', syncScheme);
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });
  if (document.head) {
    new MutationObserver(syncScheme).observe(document.head, {
      childList: true,
      subtree: true,
    });
  }

  // ---------- Helpers & Formatting ----------

  function getConversationId() {
    if (
      window.sidecar &&
      typeof window.sidecar.conversationId === 'string' &&
      window.sidecar.conversationId
    ) {
      return window.sidecar.conversationId;
    }
    const rawSearch =
      (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
        window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
      window.location.search ||
      '';
    const search = rawSearch && !rawSearch.startsWith('?') ? `?${rawSearch}` : rawSearch;
    return new URLSearchParams(search).get('conversationId') || '';
  }

  function trimTrailingZero(str) {
    return str.indexOf('.') >= 0 ? str.replace(/\.?0+$/, '') : str;
  }

  function fmtTokens(n, options) {
    const v = Math.max(0, Number(n) || 0);
    const isLimit = Boolean(options && options.isLimit);

    // Native 1 MiB / 2 MiB context windows read cleaner as 1M / 2M.
    if (isLimit && v > 0 && v % 1048576 === 0) {
      return `${v / 1048576}M`;
    }
    if (v >= 1e9) {
      const b = v / 1e9;
      const digits = b >= 100 ? 0 : b >= 10 ? 1 : 2;
      return `${trimTrailingZero(b.toFixed(digits))}B`;
    }
    if (v >= 1e6) {
      const m = v / 1e6;
      const digits = m >= 100 ? 0 : 1;
      const rounded = Number(m.toFixed(digits));
      if (rounded >= 1000) return '1B';
      return `${trimTrailingZero(m.toFixed(digits))}M`;
    }
    if (v >= 1e3) {
      const k = v / 1e3;
      const rounded = Number(k.toFixed(1));
      if (rounded >= 1000) return '1M';
      return `${trimTrailingZero(k.toFixed(1))}K`;
    }
    return String(Math.round(v));
  }

  function fmtPercent(pct) {
    const v = Number(pct);
    if (!Number.isFinite(v) || v <= 0) return '0%';
    if (v < 0.1) return '<0.1%';
    return `${trimTrailingZero(v.toFixed(1))}%`;
  }

  function fmtTablePercent(pct) {
    const v = Number(pct);
    if (!Number.isFinite(v) || v <= 0) return '0%';
    if (v < 0.1) return '<0.1%';
    if (v >= 99.95) return '100%';
    return `${v.toFixed(1)}%`;
  }

  function fmtIntPercent(ratio) {
    const v = Number(ratio);
    if (!Number.isFinite(v) || v <= 0) return '0%';
    return `${Math.min(100, Math.round(v * 100))}%`;
  }

  function plural(count, singular, pluralWord) {
    const n = Math.max(0, Math.round(Number(count) || 0));
    return `${n} ${n === 1 ? singular : pluralWord}`;
  }

  function sanitizePrefs(raw, base) {
    const fallback = base || DEFAULT_PREFS;
    const src = raw && typeof raw === 'object' ? raw : {};
    const windowMode =
      src.windowMode === 'calendar' || src.windowMode === 'rolling'
        ? src.windowMode
        : fallback.windowMode;
    const lastGlobalBucket =
      src.lastGlobalBucket === 'day' ||
      src.lastGlobalBucket === 'week' ||
      src.lastGlobalBucket === 'month'
        ? src.lastGlobalBucket
        : fallback.lastGlobalBucket;
    const breakdownExpanded =
      typeof src.breakdownExpanded === 'boolean'
        ? src.breakdownExpanded
        : fallback.breakdownExpanded;
    return { windowMode, lastGlobalBucket, breakdownExpanded };
  }

  function loadInitialPrefs() {
    if (window.__CU_PREFS__ && typeof window.__CU_PREFS__ === 'object') {
      return sanitizePrefs(window.__CU_PREFS__, DEFAULT_PREFS);
    }
    try {
      const stored = window.localStorage.getItem(PREFS_STORAGE_KEY);
      if (stored) {
        return sanitizePrefs(JSON.parse(stored), DEFAULT_PREFS);
      }
      const legacyBreakdown = window.localStorage.getItem(LEGACY_BREAKDOWN_STORAGE_KEY);
      if (legacyBreakdown !== null) {
        return { ...DEFAULT_PREFS, breakdownExpanded: legacyBreakdown === '1' };
      }
    } catch {
      // Sandboxed webviews can block localStorage; fall back to defaults.
    }
    return { ...DEFAULT_PREFS };
  }

  function apiFetch(url, isBackground) {
    const headers = isBackground ? { 'X-Sidecar-Background-Poll': '1' } : {};
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      return window.sidecar.fetch(url, { method: 'GET', headers });
    }
    return fetch(url, { method: 'GET', headers });
  }

  function apiPost(url, payload) {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    };
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      return window.sidecar.fetch(url, init);
    }
    return fetch(url, init);
  }

  function persistPrefs(patch) {
    const snapshot = {
      windowMode: state.windowMode,
      lastGlobalBucket: state.lastGlobalBucket,
      breakdownExpanded: state.breakdownExpanded,
    };
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(snapshot));
      window.localStorage.setItem(
        LEGACY_BREAKDOWN_STORAGE_KEY,
        snapshot.breakdownExpanded ? '1' : '0'
      );
    } catch {
      // Sandboxed webviews can block localStorage; backend prefs remain authoritative.
    }
    apiPost('api/prefs', patch).catch(() => {});
  }

  function resolvePeriod(scope, mode) {
    if (scope === 'current') return 'current';
    const modeMap = WINDOW_CONFIG[mode] || WINDOW_CONFIG.calendar;
    return (modeMap[scope] || modeMap.day).period;
  }

  // ---------- DOM References ----------

  const dom = {
    runtimeError: document.getElementById('runtime-error'),
    runtimeRequired: document.getElementById('runtime-required'),
    runtimeVersion: document.getElementById('runtime-version'),
    runtimeExec: document.getElementById('runtime-exec'),
    panelBody: document.getElementById('panel-body'),

    contextSection: document.getElementById('context-section'),
    ctxEstBadge: document.getElementById('ctx-est-badge'),
    liveDot: document.getElementById('live-dot'),
    ctxModel: document.getElementById('ctx-model'),
    ctxPlaceholder: document.getElementById('ctx-placeholder'),
    ctxContent: document.getElementById('ctx-content'),
    ctxUsed: document.getElementById('ctx-used'),
    ctxLimit: document.getElementById('ctx-limit'),
    ctxPercent: document.getElementById('ctx-percent'),
    ctxProgress: document.getElementById('ctx-progress'),
    ctxBar: document.getElementById('ctx-bar'),
    ctxEmptyNote: document.getElementById('ctx-empty-note'),
    ctxBreakdownWrap: document.getElementById('ctx-breakdown-wrap'),
    breakdownToggle: document.getElementById('breakdown-toggle'),
    breakdownList: document.getElementById('breakdown-list'),

    periodButtons: Array.from(document.querySelectorAll('#period-switcher .seg-btn')),
    windowModeToggle: document.getElementById('window-mode-toggle'),
    windowModeIcon: document.getElementById('window-mode-icon'),
    usageLoading: document.getElementById('usage-loading'),
    kpiGrid: document.getElementById('kpi-grid'),
    kpiTotal: document.getElementById('kpi-total'),
    kpiIo: document.getElementById('kpi-io'),
    kpiMeta: document.getElementById('kpi-meta'),
    kpiCacheRate: document.getElementById('kpi-cache-rate'),
    kpiCached: document.getElementById('kpi-cached'),
    kpiUncached: document.getElementById('kpi-uncached'),
    usageEmptyNote: document.getElementById('usage-empty-note'),
    modelsSection: document.getElementById('models-section'),
    modelsList: document.getElementById('models-list'),
  };

  const bucketNodes = new Map();
  for (const row of dom.breakdownList.querySelectorAll('.breakdown-row')) {
    const id = row.dataset.bucket;
    bucketNodes.set(id, {
      row,
      label: row.querySelector('.bucket-label'),
      tokens: row.querySelector('.bucket-tokens'),
      percent: row.querySelector('.bucket-percent'),
    });
  }

  // ---------- Application State ----------

  const initialPrefs = loadInitialPrefs();
  const initialConvId = getConversationId();
  const state = {
    conversationId: initialConvId,
    hasConversation: Boolean(initialConvId),
    windowMode: initialPrefs.windowMode,
    lastGlobalBucket: initialPrefs.lastGlobalBucket,
    activeScope: initialConvId ? 'current' : initialPrefs.lastGlobalBucket,
    breakdownExpanded: initialPrefs.breakdownExpanded,
    modeSpinDeg: 0,
    currentEtag: '',
    usageEtag: '',
    lastCurrent: null,
    lastUsageByPeriod: Object.create(null),
    lastGlobalLoading: false,
    currentRuntimeError: null,
    usageRuntimeError: null,
    connectionError: false,
    pollTimer: null,
    loadingDelayTimer: null,
    pollInFlight: false,
    pollQueued: false,
    pollSeq: 0,
    periodSwitchSeq: 0,
    lastPollStartedAt: 0,
  };

  function getActivePeriod() {
    return resolvePeriod(state.activeScope, state.windowMode);
  }

  // ---------- Incremental Renderers ----------

  function applyBreakdownExpanded() {
    dom.breakdownToggle.setAttribute('aria-expanded', state.breakdownExpanded ? 'true' : 'false');
    dom.breakdownList.hidden = !state.breakdownExpanded;
  }

  function applyPeriodButtons(animateSwap) {
    const modeMap = WINDOW_CONFIG[state.windowMode] || WINDOW_CONFIG.calendar;
    for (const btn of dom.periodButtons) {
      const scope = btn.dataset.scope;
      const isCurrent = scope === 'current';
      if (isCurrent) {
        btn.disabled = !state.hasConversation;
        btn.title = btn.disabled ? 'No active conversation' : 'Full lifetime of this conversation';
      } else {
        const cfg = modeMap[scope] || modeMap.day;
        const fullEl = btn.querySelector('.seg-full');
        const shortEl = btn.querySelector('.seg-short');
        if (fullEl) fullEl.textContent = cfg.full;
        if (shortEl) shortEl.textContent = cfg.short;
        btn.title = cfg.title;
        if (animateSwap) {
          btn.classList.remove('is-swapping');
          void btn.offsetWidth;
          btn.classList.add('is-swapping');
        }
      }
      btn.setAttribute('aria-selected', scope === state.activeScope ? 'true' : 'false');
    }

    if (dom.windowModeToggle) {
      const toggleTitle =
        state.windowMode === 'calendar'
          ? 'Calendar window · Click for Rolling (24h / 7d / 30d)'
          : 'Rolling window · Click for Calendar (Today / Week / Month)';
      dom.windowModeToggle.title = toggleTitle;
      dom.windowModeToggle.setAttribute('aria-label', toggleTitle);
    }
  }

  function renderLiveDot() {
    const ctxState = state.lastCurrent?.context?.state;
    const isIdle = !state.hasConversation || ctxState === 'no_conversation';
    dom.liveDot.classList.toggle('is-error', state.connectionError);
    dom.liveDot.classList.toggle('is-idle', !state.connectionError && isIdle);
    if (state.connectionError) {
      dom.liveDot.title = 'Connection interrupted — retrying';
    } else if (isIdle) {
      dom.liveDot.title = 'No active conversation';
    } else {
      dom.liveDot.title = 'Live';
    }
  }

  function renderRuntimeError(err) {
    if (!err) {
      dom.runtimeError.hidden = true;
      dom.panelBody.hidden = false;
      return false;
    }
    dom.runtimeRequired.textContent = err.required || '>=22.13.0';
    dom.runtimeVersion.textContent = err.nodeVersion || 'unknown';
    dom.runtimeExec.textContent = err.execPath || 'unknown';
    dom.runtimeError.hidden = false;
    dom.panelBody.hidden = true;
    return true;
  }

  function renderContext(ctx) {
    if (!ctx || ctx.state === 'no_conversation') {
      dom.contextSection.dataset.level = 'normal';
      dom.ctxEstBadge.hidden = true;
      dom.ctxModel.textContent = '';
      dom.ctxModel.title = '';
      dom.ctxPlaceholder.hidden = false;
      dom.ctxContent.hidden = true;
      renderLiveDot();
      return;
    }

    dom.ctxPlaceholder.hidden = true;
    dom.ctxContent.hidden = false;

    const modelName = ctx.model || '';
    dom.ctxModel.textContent = modelName;
    dom.ctxModel.title = modelName;

    if (ctx.estimated === 'awaiting_generation') {
      dom.ctxEstBadge.hidden = false;
      dom.ctxEstBadge.title = 'Estimated before first model response';
    } else if (ctx.estimated === 'post_compaction') {
      dom.ctxEstBadge.hidden = false;
      dom.ctxEstBadge.title = 'Estimated immediately after compaction';
    } else {
      dom.ctxEstBadge.hidden = true;
      dom.ctxEstBadge.title = '';
    }

    const used = Math.max(0, Number(ctx.usedTokens) || 0);
    const limit = Math.max(0, Number(ctx.limitTokens) || 0);
    const pct = Math.max(0, Number(ctx.percent) || 0);
    const clampedPct = Math.min(100, pct);

    dom.ctxUsed.textContent = fmtTokens(used);
    if (limit > 0) {
      dom.ctxLimit.hidden = false;
      dom.ctxLimit.textContent = `/ ${fmtTokens(limit, { isLimit: true })}`;
      const isBudget = ctx.limitSource === 'budget';
      dom.ctxLimit.classList.toggle('is-budget', isBudget);
      dom.ctxLimit.title = isBudget
        ? 'Request budget (native model limit unavailable)'
        : '';
    } else {
      dom.ctxLimit.hidden = true;
      dom.ctxLimit.textContent = '';
      dom.ctxLimit.classList.remove('is-budget');
      dom.ctxLimit.title = '';
    }

    dom.ctxPercent.textContent = fmtPercent(pct);

    const level = pct >= 80 ? 'high' : pct >= 60 ? 'warn' : 'normal';
    dom.contextSection.dataset.level = level;

    dom.ctxProgress.setAttribute('aria-valuenow', String(Math.round(clampedPct)));
    dom.ctxBar.style.width = `${clampedPct.toFixed(2)}%`;
    dom.ctxBar.classList.toggle('has-value', used > 0 && limit > 0);

    const isEmpty = ctx.state === 'empty';
    dom.ctxEmptyNote.hidden = !isEmpty;
    dom.ctxBreakdownWrap.hidden = isEmpty;

    const bucketMap = new Map();
    if (Array.isArray(ctx.buckets)) {
      for (const b of ctx.buckets) {
        if (b && b.id) bucketMap.set(b.id, b);
      }
    }

    let peakId = null;
    let peakTokens = 0;
    for (const def of FIXED_BUCKETS) {
      const entry = bucketMap.get(def.id);
      const t = Math.max(0, Number(entry?.tokens) || 0);
      if (t > peakTokens) {
        peakTokens = t;
        peakId = def.id;
      }
    }

    for (const def of FIXED_BUCKETS) {
      const node = bucketNodes.get(def.id);
      if (!node) continue;
      const entry = bucketMap.get(def.id);
      const tokens = Math.max(0, Number(entry?.tokens) || 0);
      const sharePct = Math.max(0, Number(entry?.percent) || 0);

      node.label.textContent = entry?.label || def.label;
      node.tokens.textContent = fmtTokens(tokens);
      node.percent.textContent = fmtTablePercent(sharePct);
      node.row.classList.toggle('is-zero', tokens === 0);
      node.row.classList.toggle('is-peak', tokens > 0 && def.id === peakId);
    }

    renderLiveDot();
  }

  function createModelRowNode() {
    const row = document.createElement('div');
    row.className = 'model-row';

    const head = document.createElement('div');
    head.className = 'model-row-head';

    const name = document.createElement('span');
    name.className = 'model-name';

    const tokens = document.createElement('span');
    tokens.className = 'model-tokens';

    const share = document.createElement('span');
    share.className = 'model-share';

    const hit = document.createElement('span');
    hit.className = 'model-hit';

    head.append(name, tokens, share, hit);

    const track = document.createElement('div');
    track.className = 'model-bar-track';

    const fill = document.createElement('div');
    fill.className = 'model-bar-fill';
    track.append(fill);

    row.append(head, track);
    row._refs = { name, tokens, share, hit, fill };
    return row;
  }

  function renderModels(models) {
    const list = Array.isArray(models) ? models.filter((m) => m && (Number(m.tokens) || 0) > 0) : [];
    if (list.length === 0) {
      dom.modelsSection.hidden = true;
      return;
    }

    dom.modelsSection.hidden = false;
    const existing = dom.modelsList.children;

    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      let row = existing[i];
      if (!row) {
        row = createModelRowNode();
        dom.modelsList.appendChild(row);
      }

      const refs = row._refs;
      const displayName = m.name || 'Unknown';
      const tokens = Math.max(0, Number(m.tokens) || 0);
      const shareRatio = Math.max(0, Math.min(1, Number(m.share) || 0));
      const sharePct = shareRatio * 100;

      refs.name.textContent = displayName;
      refs.name.title = displayName;
      refs.tokens.textContent = fmtTokens(tokens);
      refs.share.textContent = fmtTablePercent(sharePct);
      refs.hit.textContent = `${fmtIntPercent(m.cacheHitRate)} hit`;
      refs.fill.style.width = `${sharePct.toFixed(2)}%`;
      refs.fill.classList.toggle('has-value', tokens > 0);
    }

    while (dom.modelsList.children.length > list.length) {
      dom.modelsList.lastElementChild.remove();
    }
  }

  function clearLoadingDelay() {
    if (state.loadingDelayTimer !== null) {
      clearTimeout(state.loadingDelayTimer);
      state.loadingDelayTimer = null;
    }
  }

  function renderUsage(data, period) {
    clearLoadingDelay();
    const isGlobal = period !== 'current';
    const isLoading = Boolean(isGlobal && data && data.loading);
    dom.usageLoading.hidden = !isLoading;

    if (!data) {
      dom.kpiTotal.textContent = '0';
      dom.kpiIo.textContent = '0 in · 0 out';
      dom.kpiMeta.textContent = isGlobal ? '0 chats · 0 reqs' : '0 reqs';
      dom.kpiCacheRate.textContent = '0%';
      dom.kpiCached.textContent = '0 cached';
      dom.kpiUncached.textContent = '0 uncached';
      dom.kpiUncached.title = '';
      dom.usageEmptyNote.hidden = true;
      dom.modelsSection.hidden = true;
      return;
    }

    const total = Math.max(0, Number(data.totalTokens) || 0);
    const input = Math.max(0, Number(data.inputTokens) || 0);
    const output = Math.max(0, Number(data.outputTokens) || 0);
    const cached = Math.max(0, Number(data.cachedInputTokens) || 0);
    const uncached = Math.max(0, Number(data.uncachedInputTokens) || 0);
    const cacheWrite = Math.max(0, Number(data.cacheWriteTokens) || 0);
    const reqs = Math.max(0, Number(data.requestCount) || 0);
    const hitRatePct = input > 0 ? Math.max(0, Math.min(100, (Number(data.cacheHitRate) || 0) * 100)) : 0;

    dom.kpiTotal.textContent = fmtTokens(total);
    dom.kpiIo.textContent = `${fmtTokens(input)} in · ${fmtTokens(output)} out`;

    if (isGlobal) {
      const chats = Math.max(0, Number(data.sessionCount) || 0);
      dom.kpiMeta.textContent = `${plural(chats, 'chat', 'chats')} · ${plural(reqs, 'req', 'reqs')}`;
    } else {
      const subs = Math.max(0, Number(data.subagentCount) || 0);
      dom.kpiMeta.textContent =
        subs > 0
          ? `${plural(reqs, 'req', 'reqs')} · ${plural(subs, 'subagent', 'subagents')}`
          : plural(reqs, 'req', 'reqs');
    }

    dom.kpiCacheRate.textContent = fmtPercent(hitRatePct);
    dom.kpiCached.textContent = `${fmtTokens(cached)} cached`;
    dom.kpiUncached.textContent = `${fmtTokens(uncached)} uncached`;
    dom.kpiUncached.title =
      cacheWrite > 0
        ? `${fmtTokens(uncached)} uncached · ${fmtTokens(cacheWrite)} cache write`
        : '';

    const isEmpty = !isLoading && total === 0 && reqs === 0;
    if (isEmpty) {
      dom.usageEmptyNote.hidden = false;
      dom.usageEmptyNote.textContent = isGlobal
        ? 'No usage recorded in this period'
        : 'Waiting for first turn';
    } else {
      dom.usageEmptyNote.hidden = true;
    }

    renderModels(data.models);
  }

  // ---------- Polling & Data Coordination ----------

  function clearPollTimer() {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (document.hidden) return;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      poll(true);
    }, delayMs);
  }

  async function fetchCurrentPayload(convId, isBackground) {
    const qs = new URLSearchParams();
    if (convId) qs.set('conversationId', convId);
    if (state.currentEtag) qs.set('etag', state.currentEtag);
    const res = await apiFetch(`api/current?${qs.toString()}`, isBackground);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function fetchUsagePayload(period, isBackground) {
    const qs = new URLSearchParams({ period });
    if (state.usageEtag) qs.set('etag', state.usageEtag);
    const res = await apiFetch(`api/usage?${qs.toString()}`, isBackground);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function poll(isBackground) {
    if (document.hidden) {
      clearPollTimer();
      return;
    }
    if (state.pollInFlight) {
      state.pollQueued = true;
      return;
    }

    clearPollTimer();
    state.pollInFlight = true;
    state.pollQueued = false;
    state.lastPollStartedAt = Date.now();
    const reqSeq = ++state.pollSeq;

    const convId = getConversationId();
    if (convId !== state.conversationId) {
      state.conversationId = convId;
      state.currentEtag = '';
    }

    const periodAtStart = getActivePeriod();
    let hadError = false;
    let needsQuickRetry = false;

    try {
      const fetchGlobal = periodAtStart !== 'current';
      const [currentResult, usageResult] = await Promise.allSettled([
        fetchCurrentPayload(convId, isBackground),
        fetchGlobal ? fetchUsagePayload(periodAtStart, isBackground) : Promise.resolve(null),
      ]);

      // Ignore responses overtaken by a manual period switch.
      if (reqSeq !== state.pollSeq) return;

      let autoSwitchedToGlobal = false;

      if (currentResult.status === 'fulfilled' && currentResult.value) {
        const cur = currentResult.value;
        if (cur.etag) state.currentEtag = cur.etag;

        if (!cur.unchanged) {
          if (cur.runtimeError) {
            state.currentRuntimeError = cur.runtimeError;
          } else {
            state.currentRuntimeError = null;
            state.lastCurrent = cur;
            state.hasConversation = Boolean(cur.hasConversation);
            if (!state.hasConversation && state.activeScope === 'current') {
              state.activeScope = state.lastGlobalBucket;
              state.usageEtag = '';
              autoSwitchedToGlobal = true;
            }
            applyPeriodButtons(false);
            renderContext(cur.context);
            if (state.activeScope === 'current') {
              renderUsage(cur.usage, 'current');
            }
          }
        }
      } else if (currentResult.status === 'rejected') {
        hadError = true;
      }

      if (fetchGlobal && !state.currentRuntimeError) {
        if (usageResult.status === 'fulfilled' && usageResult.value) {
          const u = usageResult.value;
          if (u.etag) state.usageEtag = u.etag;
          if (!u.unchanged) {
            if (u.runtimeError) {
              state.usageRuntimeError = u.runtimeError;
            } else {
              state.usageRuntimeError = null;
              state.lastUsageByPeriod[periodAtStart] = u;
              state.lastGlobalLoading = Boolean(u.loading);
              if (getActivePeriod() === periodAtStart) {
                renderUsage(u, periodAtStart);
              }
            }
          }
          if (state.lastGlobalLoading) {
            needsQuickRetry = true;
          }
        } else if (usageResult.status === 'rejected') {
          hadError = true;
        }
      }

      const activeRuntimeError = state.currentRuntimeError || state.usageRuntimeError;
      if (activeRuntimeError) {
        renderRuntimeError(activeRuntimeError);
      } else if (!hadError) {
        renderRuntimeError(null);
      }

      state.connectionError = hadError;
      renderLiveDot();

      if (autoSwitchedToGlobal && !activeRuntimeError) {
        const fallbackPeriod = getActivePeriod();
        const cachedFallback = state.lastUsageByPeriod[fallbackPeriod] || { loading: true };
        renderUsage(cachedFallback, fallbackPeriod);
        state.pollQueued = true;
      }
    } finally {
      state.pollInFlight = false;
      if (state.pollQueued) {
        state.pollQueued = false;
        poll(false);
      } else {
        scheduleNextPoll(needsQuickRetry ? LOADING_RETRY_MS : POLL_INTERVAL_MS);
      }
    }
  }

  // ---------- Interactions & Lifecycle ----------

  function switchActivePeriodDisplay(nextPeriod) {
    state.usageEtag = '';
    state.usageRuntimeError = null;
    state.lastGlobalLoading = Boolean(state.lastUsageByPeriod[nextPeriod]?.loading);
    state.pollSeq += 1;
    state.periodSwitchSeq += 1;
    clearLoadingDelay();

    if (nextPeriod === 'current') {
      renderUsage(state.lastCurrent?.usage || null, 'current');
    } else if (state.lastUsageByPeriod[nextPeriod]) {
      renderUsage(state.lastUsageByPeriod[nextPeriod], nextPeriod);
    } else {
      // Delay showing the inline indicator so fast (<180ms) switches stay flicker-free.
      dom.usageLoading.hidden = true;
      const pendingSwitchSeq = state.periodSwitchSeq;
      state.loadingDelayTimer = setTimeout(() => {
        state.loadingDelayTimer = null;
        if (
          state.periodSwitchSeq === pendingSwitchSeq &&
          getActivePeriod() === nextPeriod &&
          !state.lastUsageByPeriod[nextPeriod]
        ) {
          dom.usageLoading.hidden = false;
        }
      }, 180);
    }

    poll(false);
  }

  dom.breakdownToggle.addEventListener('click', () => {
    state.breakdownExpanded = !state.breakdownExpanded;
    persistPrefs({ breakdownExpanded: state.breakdownExpanded });
    applyBreakdownExpanded();
  });

  for (const btn of dom.periodButtons) {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.scope;
      if (!nextScope || btn.disabled || nextScope === state.activeScope) return;

      state.activeScope = nextScope;
      if (nextScope !== 'current' && state.lastGlobalBucket !== nextScope) {
        state.lastGlobalBucket = nextScope;
        persistPrefs({ lastGlobalBucket: nextScope });
      }
      applyPeriodButtons(false);
      switchActivePeriodDisplay(getActivePeriod());
    });
  }

  if (dom.windowModeToggle) {
    dom.windowModeToggle.addEventListener('click', () => {
      state.windowMode = state.windowMode === 'calendar' ? 'rolling' : 'calendar';
      state.modeSpinDeg += 180;
      if (dom.windowModeIcon) {
        dom.windowModeIcon.style.transform = `rotate(${state.modeSpinDeg}deg)`;
      }
      persistPrefs({ windowMode: state.windowMode });
      applyPeriodButtons(true);

      // Keep This Chat selected as a pure preview switch without querying global usage.
      if (state.activeScope === 'current') return;
      switchActivePeriodDisplay(getActivePeriod());
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearPollTimer();
    } else {
      poll(false);
    }
  });

  window.addEventListener('focus', () => {
    if (document.hidden) return;
    if (Date.now() - state.lastPollStartedAt >= FOCUS_COOLDOWN_MS) {
      poll(false);
    }
  });

  // ---------- Boot ----------

  applyBreakdownExpanded();
  applyPeriodButtons(false);
  renderLiveDot();
  if (!state.hasConversation) {
    renderContext({ state: 'no_conversation' });
  }
  poll(false);
})();
