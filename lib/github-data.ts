// Reads files committed by the GitHub Actions agent (data/news.json etc.)
// so the deployed app serves fresh data without waiting for a Vercel rebuild.
//
// The repo is public, so the read path must never depend on a secret: an
// expired/revoked GITHUB_DATA_TOKEN in Vercel silently broke every fetch for
// months (all three fallbacks sent the bad token), while the deployed site
// kept serving its build-time snapshot. We therefore try anonymous raw first
// and only use the token as a fallback (private forks / rate limits).
//
// commitFilesToRepo() needs "Contents: Read and write".
// dispatchWorkflow() needs "Actions: Read and write".
const DATA_BRANCH = process.env.DATA_BRANCH || 'main';

/**
 * Data repo slug. Prefers DATA_REPO, falling back to the Vercel-provided git
 * metadata so a missing env var cannot disable live data by itself.
 */
function dataRepo(): string | null {
  const explicit = process.env.DATA_REPO?.trim();
  if (explicit) return explicit;
  const owner = process.env.VERCEL_GIT_REPO_OWNER?.trim();
  const slug = process.env.VERCEL_GIT_REPO_SLUG?.trim();
  return owner && slug ? `${owner}/${slug}` : null;
}

function authHeaders(token: string | null, accept: string): Record<string, string> {
  return {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ai-news-app',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** One GET that never throws and never outlives the caller's deadline. */
async function readText(
  url: string,
  accept: string,
  token: string | null,
  signal: AbortSignal
): Promise<string | null> {
  try {
    const res = await fetch(url, {
      signal,
      cache: 'no-store',
      headers: authHeaders(token, accept),
    });
    if (!res.ok) return null;
    const text = await res.text();
    // A raw-accept request can still yield an API error envelope through
    // proxies; treat it as a miss so callers fall through to the next path.
    if (!text || text.startsWith('{"message":')) return null;
    return text;
  } catch {
    return null;
  }
}

/**
 * Read a committed file. Tries, in order:
 *   1. anonymous raw.githubusercontent (public repos — the normal case)
 *   2. authenticated raw (private repos)
 *   3. Contents API (authenticated, then anonymous; files < 1 MB)
 *   4. Git blob via tree SHA (authenticated; files > 1 MB in private repos)
 * Every attempt shares one deadline, so a slow GitHub cannot hold a request
 * open for timeoutMs × attempts.
 */
export async function fetchCommittedFile(filePath: string, timeoutMs = 25000): Promise<string | null> {
  const repo = dataRepo();
  if (!repo) return null;
  const token = process.env.GITHUB_DATA_TOKEN || null;
  const deadline = Date.now() + timeoutMs;
  const signal = () => AbortSignal.timeout(Math.max(500, deadline - Date.now()));

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${DATA_BRANCH}/${filePath}`;

  // 1. Anonymous raw — works for public repos and ignores a stale token.
  const anonymous = await readText(rawUrl, 'text/plain', null, signal());
  if (anonymous) return anonymous;

  // 2. Authenticated raw — needed for private repos.
  if (token) {
    const authed = await readText(rawUrl, 'text/plain', token, signal());
    if (authed) return authed;
  }

  // 3. Contents API with raw accept (single request, files < 1 MB).
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(DATA_BRANCH)}`;
  if (token) {
    const viaApi = await readText(apiUrl, 'application/vnd.github.raw', token, signal());
    if (viaApi) return viaApi;
  }
  const viaApiAnon = await readText(apiUrl, 'application/vnd.github.raw', null, signal());
  if (viaApiAnon) return viaApiAnon;

  // 4. Git blob via tree SHA — private files larger than 1 MB (news.json).
  if (token) {
    try {
      const treeRes = await fetch(
        `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(DATA_BRANCH)}?recursive=1`,
        { signal: signal(), cache: 'no-store', headers: authHeaders(token, 'application/vnd.github+json') }
      );
      if (treeRes.ok) {
        const tree = (await treeRes.json()) as { tree?: Array<{ path: string; sha: string; type: string }> };
        const entry = tree.tree?.find(t => t.path === filePath && t.type === 'blob');
        if (entry?.sha) {
          return await readText(
            `https://api.github.com/repos/${repo}/git/blobs/${entry.sha}`,
            'application/vnd.github.raw',
            token,
            signal()
          );
        }
      }
    } catch {
      /* ignore */
    }
  }

  return null;
}

export interface RepoFile {
  path: string;
  content: string;
}

/**
 * Commit a single JSON-serializable value to the data repo. Thin wrapper
 * over commitFilesToRepo for small stores (newsletter, engagement).
 * `skipBuild` prefixes the message with `chore: refresh` so Vercel skips
 * the rebuild — data is read at request time, not build time.
 */
export async function commitJsonFile(
  path: string,
  value: unknown,
  message: string,
  skipBuild = true
): Promise<{ ok: boolean; error?: string }> {
  const res = await commitFilesToRepo(
    [{ path, content: `${JSON.stringify(value, null, 2)}\n` }],
    skipBuild && !message.startsWith('chore: refresh') ? `chore: refresh ${message}` : message
  );
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Atomically commits multiple files to the data repo via the Git Data API
 * (single commit, supports files >1MB unlike the Contents API).
 * Returns ok:false (instead of throwing) when unconfigured/unauthorized —
 * e.g. GITHUB_DATA_TOKEN missing or lacking "Contents: write".
 */
export async function commitFilesToRepo(
  files: RepoFile[],
  message: string,
  timeoutMs = 60000
): Promise<{ ok: boolean; error?: string; commitSha?: string }> {
  const repo = dataRepo();
  const token = process.env.GITHUB_DATA_TOKEN;
  if (!repo || !token) return { ok: false, error: 'DATA_REPO or GITHUB_DATA_TOKEN not configured' };
  if (files.length === 0) return { ok: false, error: 'no files to commit' };

  const apiBase = `https://api.github.com/repos/${repo}`;
  let aborted = false;

  async function gh<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    if (aborted) throw new Error('aborted');
    const res = await fetch(`${apiBase}${urlPath}`, {
      method,
      headers: authHeaders(token!, 'application/vnd.github+json'),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`GitHub ${method} ${urlPath} -> ${res.status}: ${text.slice(0, 300)}`);
      if (res.status === 409 || res.status === 422) aborted = true;
      throw err;
    }
    return (await res.json()) as T;
  }

  try {
    const ref = await gh<{ object: { sha: string } }>('GET', `/git/ref/heads/${DATA_BRANCH}`);
    const headSha = ref.object.sha;
    const headCommit = await gh<{ tree: { sha: string } }>('GET', `/git/commits/${headSha}`);

    const blobShas: string[] = [];
    for (const file of files) {
      const blob = await gh<{ sha: string }>('POST', '/git/blobs', {
        content: file.content,
        encoding: 'utf-8',
      });
      blobShas.push(blob.sha);
    }

    const tree = await gh<{ sha: string }>('POST', '/git/trees', {
      base_tree: headCommit.tree.sha,
      tree: files.map((file, i) => ({
        path: file.path,
        mode: '100644',
        type: 'blob',
        sha: blobShas[i],
      })),
    });

    const commit = await gh<{ sha: string }>('POST', '/git/commits', {
      message,
      tree: tree.sha,
      parents: [headSha],
    });
    await gh('PATCH', `/git/refs/heads/${DATA_BRANCH}`, { sha: commit.sha, force: false });

    return { ok: true, commitSha: commit.sha };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Kick the GitHub Actions news workflow. Returns ok:false when the token
 * lacks `actions: write` so the caller can no-op instead of hanging.
 */
export async function dispatchWorkflow(
  workflowFile: string,
  timeoutMs = 15000
): Promise<{ ok: boolean; error?: string }> {
  const repo = dataRepo();
  const token = process.env.GITHUB_DATA_TOKEN;
  if (!repo || !token) return { ok: false, error: 'DATA_REPO or GITHUB_DATA_TOKEN not configured' };
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`,
      {
        method: 'POST',
        headers: authHeaders(token, 'application/vnd.github+json'),
        body: JSON.stringify({ ref: DATA_BRANCH }),
        signal: AbortSignal.timeout(timeoutMs),
        cache: 'no-store',
      }
    );
    if (res.status === 204) return { ok: true };
    const text = await res.text().catch(() => '');
    return { ok: false, error: `GitHub dispatch ${res.status}: ${text.slice(0, 300)}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
