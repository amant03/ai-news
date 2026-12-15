/**
 * Freshness evaluation for the staleness alert workflow.
 *
 * Kept dependency-free (plain ESM) so the alert job can run with nothing but
 * the Node runtime that ships on GitHub runners — if `npm ci` breaks, the
 * alerting must still work.
 */

export const NEWS_MAX_HOURS = 8;
export const MODELS_MAX_HOURS = 36;

/**
 * A news refresh is *due* well before it is *stale*: the agent's cadence is
 * 4h, so once the last run is over 3h old the next scheduled slot should
 * refresh immediately instead of waiting for the slot after. Healing at due
 * time (not alert time) is what keeps a dropped GitHub schedule slot from
 * becoming an 8h+ outage.
 */
export const NEWS_REFRESH_DUE_HOURS = 3;

/**
 * Models refresh daily, so a models refresh is due after 24h — a dropped
 * daily slot is healed by the next watchdog firing instead of waiting for
 * the 36h alert threshold.
 */
export const MODELS_REFRESH_DUE_HOURS = 24;

/** True when a refresh is due. Missing/invalid timestamps count as due. */
export function isRefreshDue(iso, now = Date.now(), maxAgeH = NEWS_REFRESH_DUE_HOURS) {
  return hoursSince(iso, now) > maxAgeH;
}

/**
 * Workflows to dispatch for a freshness report. The hourly staleness
 * watchdog dispatches these itself (via GITHUB_TOKEN) so recovery does not
 * depend on another GitHub schedule slot surviving. A forced test alert
 * dispatches nothing — it exists to test the issue path, not to start runs.
 *
 * @param {ReturnType<typeof evaluateFreshness>} report
 * @returns {string[]} workflow file names
 */
export function planDispatches(report) {
  if (!report || report.forced) return [];
  const checkedAt = Date.parse(report.checkedAt || '') || Date.now();
  const workflows = [];
  const pipeline = report.signals?.find(s => s.key === 'pipeline');
  const live = report.signals?.find(s => s.key === 'live');
  // Agent is due when the pipeline has not *succeeded* within the window,
  // or when the live site is serving stale data (an agent commit triggers
  // a rebuild, which refreshes a frozen bundle). A failed run must not
  // reset this clock — callers feed lastSuccess, not lastRun, for pipeline.
  if (
    (pipeline && isRefreshDue(pipeline.at, checkedAt, NEWS_REFRESH_DUE_HOURS)) ||
    (live && !live.unknown && live.ageH > NEWS_MAX_HOURS)
  ) {
    workflows.push('agent.yml');
  }
  const models = report.signals?.find(s => s.key === 'models');
  if (models && isRefreshDue(models.at, checkedAt, MODELS_REFRESH_DUE_HOURS)) workflows.push('models.yml');
  return workflows;
}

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
 * @param {string} [input.statusLastRun]    data/status.json lastSuccess (fallback lastRun)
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
      label: 'News pipeline (last success)',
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
