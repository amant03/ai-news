#!/usr/bin/env node
/**
 * Staleness watchdog: dispatches the refresh workflows when they are due,
 * and opens/closes a GitHub issue (which emails the repo owner) when AI
 * Pulse's data stops moving.
 *
 * Runs hourly from .github/workflows/data-alert.yml with no install step, so
 * it keeps working even if package-lock/dependencies break.
 *
 * Usage:
 *   node scripts/stale-alert.mjs             # report only (safe locally)
 *   node scripts/stale-alert.mjs --act       # create/update/close the issue
 *   node scripts/stale-alert.mjs --act --force-stale   # test the alert path
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateFreshness, formatAge, planDispatches, NEWS_MAX_HOURS, MODELS_MAX_HOURS } from '../lib/freshness.mjs';

const ACT = process.argv.includes('--act');
const FORCE_STALE = process.argv.includes('--force-stale');
const LIVE = process.env.LIVE_SITE_URL || 'https://ai-news-one-sigma.vercel.app';
const REPO = process.env.GITHUB_REPOSITORY || 'amant03/ai-news';
const OWNER = REPO.split('/')[0];
const LABEL = 'data-stale';
const TITLE = '🚨 AI Pulse is not updating (stale data detected)';

function readJson(rel) {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), rel), 'utf8'));
  } catch {
    return null;
  }
}

function newestPublishedAt(news) {
  const items = Array.isArray(news) ? news : news?.items || [];
  let newest = 0;
  for (const item of items) {
    const t = Date.parse(item?.published_at || '');
    if (Number.isFinite(t) && t > newest) newest = t;
  }
  return newest ? new Date(newest).toISOString() : null;
}

async function probeLive() {
  try {
    const res = await fetch(`${LIVE}/api/news?limit=1`, {
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': 'ai-pulse-staleness-alert' },
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.json();
    return { lastUpdated: body?.lastUpdated || null, total: body?.total ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', env: process.env });
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return (result.stdout || '').trim();
}

function openAlerts() {
  try {
    const out = gh(['issue', 'list', '--repo', REPO, '--label', LABEL, '--state', 'open', '--json', 'number,title']);
    return JSON.parse(out || '[]');
  } catch {
    return [];
  }
}

function ensureLabel() {
  try {
    gh(['label', 'create', LABEL, '--repo', REPO, '--color', 'B60205', '--description', 'Automated data staleness alert', '--force']);
  } catch {
    /* non-fatal: the issue will simply have no label */
  }
}

function marker(report) {
  const rows = report.signals
    .map(s => {
      const value = s.unknown ? `\`${s.unknown}\`` : s.at ? `\`${s.at}\`` : 'missing';
      const age = s.unknown ? 'unknown' : formatAge(s.ageH);
      return `| ${s.label} | ${value} | ${age} | ${s.maxH}h |`;
    })
    .join('\n');
  return `## 🚨 AI Pulse stops updating

@${OWNER} — automated check at \`${report.checkedAt}\` found data older than the threshold.

| Signal | Timestamp | Age | Threshold |
|---|---|---|---|
${rows}

Newest news item: **${formatAge(report.newestItemAgeH)}** old.${report.forced ? '\n\n> ⚠️ This alert was triggered manually (`force-stale`) to test the alerting path.' : ''}

### What to check
1. **Agent runs** — https://github.com/${REPO}/actions/workflows/agent.yml
2. **Health check** — https://github.com/${REPO}/actions/workflows/data-check.yml
3. **Live status** — ${LIVE}/api/status
4. **Vercel deployments** — https://vercel.com/dashboard

### Auto-recovery already attempted
This watchdog dispatches \`agent.yml\` / \`models.yml\` itself (and the 4-hour
health check re-dispatches them too, news >${NEWS_MAX_HOURS}h, models >${MODELS_MAX_HOURS}h).
If this issue is still open, those runs are failing or GitHub is dropping
their schedule slots faster than the dispatches can land.

This issue closes itself as soon as the data is fresh again.
`;
}

const status = readJson('data/status.json') || {};
const news = readJson('data/news.json');
const models = readJson('data/ai-trends.json') || {};
const live = await probeLive();

const report = evaluateFreshness({
  // Prefer lastSuccess: a failed run bumps lastRun and must not mask staleness.
  statusLastRun: status.lastSuccess || status.lastRun,
  newestItem: newestPublishedAt(news),
  modelsUpdatedAt: models.updatedAt,
  liveLastUpdated: live.lastUpdated,
  liveError: live.error,
  forceStale: FORCE_STALE,
});

const body = marker(report);
if (report.stale) {
  console.log(body);
} else {
  const summary = report.signals
    .map(s => `${s.key}=${s.unknown ? `unknown(${s.unknown})` : formatAge(s.ageH)}`)
    .join(' ');
  console.log(`[stale-alert] fresh | ${summary} | newest item ${formatAge(report.newestItemAgeH)}`);
}
console.log(`[stale-alert] stale=${report.stale} forced=${report.forced} live=${live.error ? `error:${live.error}` : live.lastUpdated}`);

if (!ACT) process.exit(0);

if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
  console.error('[stale-alert] --act requires GH_TOKEN/GITHUB_TOKEN');
  process.exit(1);
}

// Heal first, notify second: dispatch any refresh workflow that is due.
// workflow_dispatch via GITHUB_TOKEN does trigger runs, so this watchdog is
// an independent clock from the (droppable) schedule events themselves.
for (const workflow of planDispatches(report)) {
  try {
    gh(['workflow', 'run', workflow, '--repo', REPO, '--ref', 'main']);
    console.log(`[stale-alert] dispatched ${workflow}`);
  } catch (error) {
    console.error(`[stale-alert] dispatch ${workflow} failed: ${error.message}`);
  }
}

const open = openAlerts().filter(issue => issue.title === TITLE);
const bodyFile = path.join(os.tmpdir(), `ai-pulse-stale-${Date.now()}.md`);
fs.writeFileSync(bodyFile, body);

try {
  if (report.stale) {
    ensureLabel();
    if (open.length === 0) {
      const created = gh([
        'issue', 'create',
        '--repo', REPO,
        '--title', TITLE,
        '--body-file', bodyFile,
        '--label', LABEL,
        '--assignee', OWNER,
      ]);
      console.log(`[stale-alert] opened ${created}`);
    } else {
      // Refresh the body without spamming notifications every hour.
      gh(['issue', 'edit', String(open[0].number), '--repo', REPO, '--body-file', bodyFile]);
      console.log(`[stale-alert] refreshed issue #${open[0].number}`);
    }
  } else if (open.length > 0) {
    for (const issue of open) {
      gh(['issue', 'close', String(issue.number), '--repo', REPO, '--comment', `✅ Data is fresh again (checked ${report.checkedAt}). Closing automatically.`]);
      console.log(`[stale-alert] closed issue #${issue.number}`);
    }
  } else {
    console.log('[stale-alert] fresh — nothing to do');
  }
} finally {
  fs.rmSync(bodyFile, { force: true });
}
