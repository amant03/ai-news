import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Regression tests for the data-repo read path.
 *
 * Production outage (Sep–Dec 2026): a revoked GITHUB_DATA_TOKEN was sent on
 * every request, so all three fallbacks failed even though the repo is public
 * and anonymous reads work. The site silently served its build-time snapshot.
 */
const RAW = 'https://raw.githubusercontent.com/owner/repo/main/data/status.json';

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers as Record<string, string>) || {};
}

describe('fetchCommittedFile', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATA_REPO', 'owner/repo');
    vi.stubEnv('DATA_BRANCH', 'main');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('reads a public repo anonymously', async () => {
    const fetchMock = vi.fn(async () => new Response('{"a":1}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const { fetchCommittedFile } = await import('@/lib/github-data');
    await expect(fetchCommittedFile('data/status.json', 5000)).resolves.toBe('{"a":1}');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(RAW);
    expect(headersOf(init).Authorization).toBeUndefined();
  });

  it('does not let an expired token break public reads', async () => {
    vi.stubEnv('GITHUB_DATA_TOKEN', 'ghp_revoked');
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (headersOf(init).Authorization) {
        return new Response('{"message":"Bad credentials"}', { status: 401 });
      }
      return new Response('{"ok":true}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchCommittedFile } = await import('@/lib/github-data');
    await expect(fetchCommittedFile('data/status.json', 5000)).resolves.toBe('{"ok":true}');

    // The first attempt must be anonymous so a stale secret can never poison it.
    expect(headersOf(fetchMock.mock.calls[0][1]).Authorization).toBeUndefined();
  });

  it('uses the token only after anonymous access is refused (private repos)', async () => {
    vi.stubEnv('GITHUB_DATA_TOKEN', 'ghp_valid');
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!headersOf(init).Authorization) return new Response('404: Not Found', { status: 404 });
      return new Response('{"private":true}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchCommittedFile } = await import('@/lib/github-data');
    await expect(fetchCommittedFile('data/status.json', 5000)).resolves.toBe('{"private":true}');
    expect(headersOf(fetchMock.mock.calls[0][1]).Authorization).toBeUndefined();
    expect(headersOf(fetchMock.mock.calls[1][1]).Authorization).toBe('Bearer ghp_valid');
  });

  it('does not treat an API error envelope as file content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"message":"Not Found"}', { status: 200 }))
    );

    const { fetchCommittedFile } = await import('@/lib/github-data');
    await expect(fetchCommittedFile('data/status.json', 3000)).resolves.toBeNull();
  });

  it('falls back to Vercel git metadata when DATA_REPO is missing', async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('VERCEL_GIT_REPO_OWNER', 'owner');
    vi.stubEnv('VERCEL_GIT_REPO_SLUG', 'repo');
    vi.stubEnv('DATA_BRANCH', 'main');
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const { fetchCommittedFile } = await import('@/lib/github-data');
    await expect(fetchCommittedFile('data/status.json', 5000)).resolves.toBe('{"ok":true}');
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(RAW);
  });
});
