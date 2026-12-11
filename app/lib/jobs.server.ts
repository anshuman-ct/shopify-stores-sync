// Big compares take longer than the dev tunnel lets one request run (Cloudflare cuts it at 100 s),
// so they run here in the background and the page asks again until the result is ready.
// shortcut: in-memory, so a server restart drops running jobs; fine for one app process.

type Job = { promise: Promise<unknown>; settled?: { ok: true; value: unknown } | { ok: false; error: unknown }; at: number };
const jobs = new Map<string, Job>();

/** A finished result nobody collected is stale after this; asking again then starts over. */
const KEEP_MS = 60_000;

/**
 * Runs `run` once per `key`, waiting up to `waitMs` for it. Returns its value once it has finished
 * (and forgets it, so the next ask starts fresh), or `{ done: false }` while it is still running.
 */
export async function poll<T>(key: string, run: () => Promise<T>, waitMs = 20_000): Promise<{ done: true; value: T } | { done: false }> {
  let job = jobs.get(key);
  if (job?.settled && Date.now() - job.at > KEEP_MS) job = undefined;
  if (!job) {
    const created: Job = { at: Date.now(), promise: Promise.resolve() };
    created.promise = run().then(
      (value) => void Object.assign(created, { settled: { ok: true, value }, at: Date.now() }),
      (error) => void Object.assign(created, { settled: { ok: false, error }, at: Date.now() }),
    );
    jobs.set(key, (job = created));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
  clearTimeout(timer);
  if (!job.settled) return { done: false };
  jobs.delete(key);
  if (!job.settled.ok) throw job.settled.error;
  return { done: true, value: job.settled.value as T };
}
