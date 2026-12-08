// Opens a PR that adds one change-set file, using GitHub's REST API with a
// fine-grained token (Contents + Pull requests: read and write) from .env.

const API = "https://api.github.com";

async function github<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set in .env");
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path} failed: ${res.status} ${body.message ?? ""}`);
  return body as T;
}

export async function openPullRequest(opts: {
  branch: string;
  path: string;
  content: string;
  title: string;
  body: string;
}): Promise<string> {
  const repo = process.env.GITHUB_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("GITHUB_REPO must be set to owner/name in .env");

  const { default_branch } = await github<{ default_branch: string }>(`/repos/${repo}`);
  const base = await github<{ object: { sha: string } }>(`/repos/${repo}/git/ref/heads/${default_branch}`);
  await github(`/repos/${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${opts.branch}`, sha: base.object.sha }),
  });
  await github(`/repos/${repo}/contents/${opts.path}`, {
    method: "PUT",
    body: JSON.stringify({
      message: opts.title,
      content: Buffer.from(opts.content).toString("base64"),
      branch: opts.branch,
    }),
  });
  const pr = await github<{ html_url: string }>(`/repos/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: opts.title, head: opts.branch, base: default_branch, body: opts.body }),
  });
  return pr.html_url;
}
