// Reads the repo's snapshot and opens PRs that edit it, using GitHub's REST API with
// a fine-grained token (Contents + Pull requests: read and write) from .env.

const API = "https://api.github.com";

function call(path: string, init: RequestInit = {}, accept = "application/vnd.github+json") {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set in .env");
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
  });
}

async function github<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await call(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path} failed: ${res.status} ${body.message ?? ""}${body.errors ? ` ${JSON.stringify(body.errors)}` : ""}`);
  return body as T;
}

/** The repo, its default branch and that branch's head commit. */
async function head() {
  const repo = process.env.GITHUB_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("GITHUB_REPO must be set to owner/name in .env");
  const { default_branch } = await github<{ default_branch: string }>(`/repos/${repo}`);
  const ref = await github<{ object: { sha: string } }>(`/repos/${repo}/git/ref/heads/${default_branch}`);
  return { repo, branch: default_branch, sha: ref.object.sha };
}

/** Every file under `prefix` on the default branch (path → blob id). */
export async function readTree(prefix: string): Promise<Map<string, string>> {
  const { repo, sha } = await head();
  const { tree, truncated } = await github<{ tree: { path: string; type: string; sha: string }[]; truncated: boolean }>(
    `/repos/${repo}/git/trees/${sha}?recursive=1`,
  );
  if (truncated) throw new Error("The repo is too large to read in one call");
  return new Map(tree.filter((t) => t.type === "blob" && t.path.startsWith(prefix)).map((t) => [t.path, t.sha]));
}

/** A file's text on the default branch, or null if it doesn't exist. */
export async function readFile(path: string): Promise<string | null> {
  const { repo, sha } = await head();
  // The raw media type works past the 1 MB limit of the JSON contents response.
  const res = await call(`/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, {}, "application/vnd.github.raw+json");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET ${path} failed: ${res.status}`);
  return res.text();
}

/** Opens a PR with one commit that writes `files` (null deletes the file). */
export async function openPullRequest(opts: {
  branch: string;
  files: Record<string, string | null>;
  title: string;
  body: string;
}): Promise<string> {
  const { repo, branch, sha } = await head();
  const base = await github<{ tree: { sha: string } }>(`/repos/${repo}/git/commits/${sha}`);
  const tree = await github<{ sha: string }>(`/repos/${repo}/git/trees`, {
    method: "POST",
    body: JSON.stringify({
      base_tree: base.tree.sha,
      tree: Object.entries(opts.files).map(([path, content]) =>
        content === null ? { path, mode: "100644", type: "blob", sha: null } : { path, mode: "100644", type: "blob", content },
      ),
    }),
  });
  const commit = await github<{ sha: string }>(`/repos/${repo}/git/commits`, {
    method: "POST",
    body: JSON.stringify({ message: opts.title, tree: tree.sha, parents: [sha] }),
  });
  await github(`/repos/${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${opts.branch}`, sha: commit.sha }),
  });
  const pr = await github<{ html_url: string }>(`/repos/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: opts.title, head: opts.branch, base: branch, body: opts.body }),
  });
  return pr.html_url;
}
