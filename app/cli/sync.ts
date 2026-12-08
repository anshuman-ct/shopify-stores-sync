// Applies a merged change set to its target store. Run by the GitHub workflow on merge,
// or locally (needs STORES, SHOPIFY_API_KEY and SHOPIFY_API_SECRET in the environment):
//   node --env-file=.env app/cli/sync.ts apply changes/<id>.json [--dry-run]
import fs from "node:fs";
import { applyChangeSet, renderReport } from "../lib/apply.server.ts";
import type { ChangeSet } from "../lib/changeset.ts";

const [command, file, ...flags] = process.argv.slice(2);
if (command !== "apply" || !file) {
  console.error("Usage: node app/cli/sync.ts apply <changes/<id>.json> [--dry-run]");
  process.exit(2);
}

const dryRun = flags.includes("--dry-run");
const changeSet = JSON.parse(fs.readFileSync(file, "utf8")) as ChangeSet;
const results = await applyChangeSet(changeSet, { dryRun });
const report = renderReport(changeSet, results, dryRun);

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
// Anything not applied (conflict, failure) fails the run so it gets noticed.
process.exit(results.every((r) => r.outcome === "applied" || r.outcome === "would apply") ? 0 : 1);
