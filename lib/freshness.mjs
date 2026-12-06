/**
 * Freshness evaluation for the staleness alert workflow.
 *
 * Kept dependency-free (plain ESM) so the alert job can run with nothing but
 * the Node runtime that ships on GitHub runners — if `npm ci` breaks, the
 * alerting must still work.
 */

export const NEWS_MAX_HOURS = 8;
export const MODELS_MAX_HOURS = 36;

/** Hours elapsed since an ISO timestamp. Infinity for missing/invalid input. */
export function hoursSince(iso, now = Date.now()) {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return Infinity;
  return Math.max(0, (now - t) / 3_600_000);
}

export function formatAge(hours) {
  return Number.isFinite(hours) ? `${hours.toFixed(1)}h` : 'never';
}

/**
 * @param {object} input
 * @param {number} [input.now]
 * @param {string} [input.statusLastRun]    data/status.json lastRun
 * @param {string} [input.newestItem]       newest published_at in data/news.json
 * @param {string} [input.modelsUpdatedAt]  data/ai-trends.json updatedAt
 * @param {string} [input.liveLastUpdated]  live /api/news lastUpdated
 * @param {string} [input.liveError]        set when the live probe failed
 * @param {boolean} [input.forceStale]      test hook for workflow_dispatch
 */
export function evaluateFreshness(input = {}) {
  const {
    now = Date.now(),
    statusLastRun,
    newestItem,
    modelsUpdatedAt,
    liveLastUpdated,
    liveError,
    forceStale = false,
    newsMaxHours = NEWS_MAX_HOURS,
    modelsMaxHours = MODELS_MAX_HOURS,
  } = input;

  /** @type {{key:string,label:string,at:string|null,ageH:number,maxH:number,unknown?:string}[]} */
  const signals = [
    {
      key: 'pipeline',
      label: 'News pipeline (last run)',
      at: statusLastRun || null,
      ageH: hoursSince(statusLastRun, now),
      maxH: newsMaxHours,
    },
    {
      key: 'live',
      label: 'Live site data',
      at: liveLastUpdated || null,
      ageH: hoursSince(liveLastUpdated, now),
      maxH: newsMaxHours,
      unknown: !liveLastUpdated && liveError ? liveError : undefined,
    },
    {
      key: 'models',
      label: 'Models & leaderboards',
      at: modelsUpdatedAt || null,
      ageH: hoursSince(modelsUpdatedAt, now),
      maxH: modelsMaxHours,
    },
  ];

  // A live probe failure (network blip, transient 5xx) is reported but is not
  // by itself proof of staleness — the pipeline signal covers real data rot.
  const reasons = signals.filter(s => !s.unknown && s.ageH > s.maxH);

  return {
    stale: forceStale || reasons.length > 0,
    forced: forceStale,
    checkedAt: new Date(now).toISOString(),
    signals,
    newestItemAgeH: hoursSince(newestItem, now),
    reasons,
  };
}
