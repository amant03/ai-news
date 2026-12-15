import { describe, it, expect } from 'vitest';
import {
  evaluateFreshness,
  hoursSince,
  formatAge,
  isRefreshDue,
  planDispatches,
  NEWS_MAX_HOURS,
  MODELS_MAX_HOURS,
  NEWS_REFRESH_DUE_HOURS,
  MODELS_REFRESH_DUE_HOURS,
} from '@/lib/freshness.mjs';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe('hoursSince', () => {
  it('returns Infinity for missing or invalid timestamps', () => {
    expect(hoursSince(undefined, NOW)).toBe(Infinity);
    expect(hoursSince('not-a-date', NOW)).toBe(Infinity);
  });

  it('measures elapsed hours', () => {
    expect(hoursSince(hoursAgo(2), NOW)).toBeCloseTo(2, 5);
  });
});

describe('formatAge', () => {
  it('formats finite values and never', () => {
    expect(formatAge(1.234)).toBe('1.2h');
    expect(formatAge(Infinity)).toBe('never');
  });
});

describe('evaluateFreshness', () => {
  const fresh = {
    now: NOW,
    statusLastRun: hoursAgo(1),
    newestItem: hoursAgo(1),
    modelsUpdatedAt: hoursAgo(2),
    liveLastUpdated: hoursAgo(1),
  };

  it('is not stale when every signal is within its threshold', () => {
    const r = evaluateFreshness(fresh);
    expect(r.stale).toBe(false);
    expect(r.reasons).toEqual([]);
    expect(r.checkedAt).toBe('2026-12-06T12:00:00.000Z');
  });

  it('alerts when the news pipeline has not run for longer than 8h', () => {
    const r = evaluateFreshness({ ...fresh, statusLastRun: hoursAgo(9) });
    expect(r.stale).toBe(true);
    expect(r.reasons.map(x => x.key)).toContain('pipeline');
    expect(NEWS_MAX_HOURS).toBe(8);
  });

  it('alerts when the live site serves stale data even if the repo is fresh', () => {
    const r = evaluateFreshness({ ...fresh, liveLastUpdated: hoursAgo(9) });
    expect(r.stale).toBe(true);
    expect(r.reasons.map(x => x.key)).toEqual(['live']);
  });

  it('alerts when models and leaderboards stop refreshing', () => {
    const r = evaluateFreshness({ ...fresh, modelsUpdatedAt: hoursAgo(40) });
    expect(r.stale).toBe(true);
    expect(r.reasons.map(x => x.key)).toEqual(['models']);
    expect(MODELS_MAX_HOURS).toBe(36);
  });

  it('does not alert on a transient live-probe failure alone', () => {
    const r = evaluateFreshness({ ...fresh, liveLastUpdated: undefined, liveError: 'ETIMEDOUT' });
    expect(r.stale).toBe(false);
    expect(r.signals.find(s => s.key === 'live')?.unknown).toBe('ETIMEDOUT');
  });

  it('treats a missing pipeline timestamp as stale', () => {
    const r = evaluateFreshness({ ...fresh, statusLastRun: undefined });
    expect(r.stale).toBe(true);
    expect(r.reasons.map(x => x.key)).toContain('pipeline');
  });

  it('supports the manual force-stale test hook', () => {
    const r = evaluateFreshness({ ...fresh, forceStale: true });
    expect(r.stale).toBe(true);
    expect(r.forced).toBe(true);
    expect(r.reasons).toEqual([]);
  });
});

describe('isRefreshDue', () => {
  it('is not due within the refresh window', () => {
    expect(NEWS_REFRESH_DUE_HOURS).toBe(3);
    expect(isRefreshDue(hoursAgo(1), NOW)).toBe(false);
    expect(isRefreshDue(hoursAgo(2.9), NOW)).toBe(false);
  });

  it('is due after the refresh window', () => {
    expect(isRefreshDue(hoursAgo(3.1), NOW)).toBe(true);
    expect(isRefreshDue(hoursAgo(12), NOW)).toBe(true);
  });

  it('is due when the timestamp is missing or invalid (safe direction)', () => {
    expect(isRefreshDue(undefined, NOW)).toBe(true);
    expect(isRefreshDue('not-a-date', NOW)).toBe(true);
    expect(isRefreshDue(null, NOW)).toBe(true);
  });

  it('is not due for a future timestamp (clock skew)', () => {
    expect(isRefreshDue(hoursAgo(-1), NOW)).toBe(false);
  });

  it('honours a custom window', () => {
    expect(isRefreshDue(hoursAgo(5), NOW, 8)).toBe(false);
    expect(isRefreshDue(hoursAgo(9), NOW, 8)).toBe(true);
  });
});

describe('planDispatches', () => {
  const base = {
    now: NOW,
    statusLastRun: hoursAgo(1),
    newestItem: hoursAgo(1),
    modelsUpdatedAt: hoursAgo(2),
    liveLastUpdated: hoursAgo(1),
  };

  it('dispatches nothing when data is fresh', () => {
    expect(planDispatches(evaluateFreshness(base))).toEqual([]);
  });

  it('dispatches the news agent once a refresh is due, before the 8h alert threshold', () => {
    const r = evaluateFreshness({ ...base, statusLastRun: hoursAgo(4) });
    expect(r.stale).toBe(false); // below alert threshold, but a refresh is due
    expect(planDispatches(r)).toEqual(['agent.yml']);
  });

  it('dispatches the models workflow when models are past their threshold', () => {
    const r = evaluateFreshness({ ...base, modelsUpdatedAt: hoursAgo(40) });
    expect(planDispatches(r)).toEqual(['models.yml']);
  });

  it('dispatches models at the 24h due window, before the 36h alert threshold', () => {
    expect(MODELS_REFRESH_DUE_HOURS).toBe(24);
    const r = evaluateFreshness({ ...base, modelsUpdatedAt: hoursAgo(25) });
    expect(r.stale).toBe(false);
    expect(planDispatches(r)).toEqual(['models.yml']);
  });

  it('dispatches the agent when the live site is stale even if the pipeline just ran', () => {
    const r = evaluateFreshness({ ...base, liveLastUpdated: hoursAgo(9) });
    expect(planDispatches(r)).toEqual(['agent.yml']);
  });

  it('dispatches both when both are stale', () => {
    const r = evaluateFreshness({ ...base, statusLastRun: hoursAgo(30), modelsUpdatedAt: hoursAgo(40) });
    expect(planDispatches(r)).toEqual(['agent.yml', 'models.yml']);
  });

  it('dispatches nothing for a forced test alert', () => {
    const r = evaluateFreshness({ ...base, forceStale: true });
    expect(planDispatches(r)).toEqual([]);
  });
});
