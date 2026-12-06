import { describe, it, expect } from 'vitest';
import {
  evaluateFreshness,
  hoursSince,
  formatAge,
  NEWS_MAX_HOURS,
  MODELS_MAX_HOURS,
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
