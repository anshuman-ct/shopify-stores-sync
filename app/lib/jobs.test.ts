import { test } from "node:test";
import assert from "node:assert/strict";
import { poll } from "./jobs.server.ts";
import { throttleWaitMs } from "./stores.server.ts";

test("poll runs a job once, reports it running, then hands over its result and forgets it", async () => {
  let runs = 0;
  let finish!: (v: string) => void;
  const run = () => {
    runs++;
    return new Promise<string>((r) => (finish = r));
  };
  assert.deepEqual(await poll("k", run, 5), { done: false });
  assert.deepEqual(await poll("k", run, 5), { done: false });
  finish("result");
  assert.deepEqual(await poll("k", run, 5), { done: true, value: "result" });
  assert.equal(runs, 1);
  // Collected, so asking again starts over.
  assert.deepEqual(await poll("k", run, 5), { done: false });
  assert.equal(runs, 2);
});

test("poll rethrows a failed job's error", async () => {
  await assert.rejects(poll("bad", () => Promise.reject(new Error("boom")), 50), /boom/);
});

test("throttleWaitMs waits until the bucket can pay for the query, and is null when not throttled", () => {
  const throttled = (available: number) => ({
    errors: [{ extensions: { code: "THROTTLED" } }],
    extensions: { cost: { requestedQueryCost: 903, throttleStatus: { currentlyAvailable: available, restoreRate: 100 } } },
  });
  assert.equal(throttleWaitMs(throttled(503)), 4200);
  assert.equal(throttleWaitMs(throttled(900)), 500);
  assert.equal(throttleWaitMs({ errors: [{ extensions: { code: "ACCESS_DENIED" } }] }), null);
  assert.equal(throttleWaitMs({}), null);
});
