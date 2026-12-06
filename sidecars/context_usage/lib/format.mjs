const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_MS = 15 * 60 * 1000;
const ROLLING_ALIGN_MS = 60 * 1000;
const ROLLING_SPAN_MS = Object.freeze({
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
});
const VALID_USAGE_PERIODS = new Set(['today', 'week', 'month', '24h', '7d', '30d']);

const dateFormatters = new Map();
const dateTimeFormatters = new Map();
const windowSlotCache = new Map();

/**
 * Validates that a conversation identifier is a canonical UUID string.
 */
export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Rounds a floating-point number to a fixed number of decimal places.
 */
export function roundTo(value, decimals = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Returns the host's local IANA timezone identifier.
 */
export function getLocalTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function getDateFormatter(timeZone) {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function getDateTimeFormatter(timeZone) {
  let fmt = dateTimeFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dateTimeFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function localDateParts(ms, timeZone) {
  const isoDate = getDateFormatter(timeZone).format(ms);
  const [y, m, d] = isoDate.split('-').map(Number);
  return { year: y, month: m, day: d, isoDate };
}

function wallClockAsUtcMs(ms, timeZone) {
  const parts = getDateTimeFormatter(timeZone).formatToParts(ms);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/**
 * Resolves the UTC epoch millisecond for local `year-month-day 00:00:00.000` in `timeZone`.
 * Iterative offset refinements handle arbitrary offsets and DST transitions accurately.
 */
function localMidnightUtcMs(year, month, day, timeZone) {
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const observed = wallClockAsUtcMs(guess, timeZone);
    const diff = observed - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

function computeCalendarBounds(nowMs, timeZone) {
  const { year, month, day } = localDateParts(nowMs, timeZone);
  const todayStart = localMidnightUtcMs(year, month, day, timeZone);

  // Compute Monday of the current ISO week in calendar-date space before resolving midnight.
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const daysSinceMonday = (utcDay + 6) % 7;
  const mondayDate = new Date(Date.UTC(year, month - 1, day - daysSinceMonday));
  const weekStart = localMidnightUtcMs(
    mondayDate.getUTCFullYear(),
    mondayDate.getUTCMonth() + 1,
    mondayDate.getUTCDate(),
    timeZone
  );

  const monthStart = localMidnightUtcMs(year, month, 1, timeZone);
  return { today: todayStart, week: weekStart, month: monthStart };
}

/**
 * Returns the UTC epoch ms for the start of `today`, `week` (Monday 00:00), or `month` (1st 00:00)
 * in the specified timezone, using a 15-minute slot cache safe across DST boundaries.
 */
export function getCalendarWindowStart(period, nowMs = Date.now(), timeZone = getLocalTimeZone()) {
  const slot = Math.floor(nowMs / SLOT_MS);
  const cacheKey = `${timeZone}:${slot}`;
  let bounds = windowSlotCache.get(cacheKey);
  if (!bounds) {
    const slotStartMs = slot * SLOT_MS;
    const slotEndMs = slotStartMs + SLOT_MS - 1;
    const startDate = getDateFormatter(timeZone).format(slotStartMs);
    const endDate = getDateFormatter(timeZone).format(slotEndMs);
    if (startDate === endDate) {
      bounds = computeCalendarBounds(slotStartMs, timeZone);
      if (windowSlotCache.size > 64) {
        windowSlotCache.clear();
      }
      windowSlotCache.set(cacheKey, bounds);
    } else {
      // Slot straddles local midnight; compute directly for the exact timestamp.
      bounds = computeCalendarBounds(nowMs, timeZone);
    }
  }
  return bounds[period] ?? bounds.today;
}

/**
 * Normalizes a requested global usage period (`today`/`week`/`month` or `24h`/`7d`/`30d`).
 */
export function normalizeUsagePeriod(period) {
  return typeof period === 'string' && VALID_USAGE_PERIODS.has(period) ? period : 'today';
}

/**
 * Returns the UTC epoch ms start of a calendar or rolling usage window.
 * Rolling starts are floored to minute boundaries so 2-second polls reuse cached ETags within each minute.
 */
export function getUsageWindowStart(period, nowMs = Date.now(), timeZone = getLocalTimeZone()) {
  const normalized = normalizeUsagePeriod(period);
  const rollingSpan = ROLLING_SPAN_MS[normalized];
  if (rollingSpan) {
    const alignedNowMs = Math.floor(nowMs / ROLLING_ALIGN_MS) * ROLLING_ALIGN_MS;
    return alignedNowMs - rollingSpan;
  }
  return getCalendarWindowStart(normalized, nowMs, timeZone);
}
