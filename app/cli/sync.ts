// Applies what a merge changed in the repo's store snapshots (stores/<shop>/metaobjects/**)
// to each store. Run by the GitHub workflow on push to main, or locally (needs STORES,
// SHOPIFY_API_KEY and SHOPIFY_API_SECRET in the environment):
//   node --env-file=.env app/cli/sync.ts apply <before-commit> <after-commit> [--dry-run]
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { OK_OUTCOMES, applyChangeSet, renderReport } from "../lib/apply.server.ts";
import { buildItem, type ChangeItem } from "../lib/changeset.ts";
import { SNAPSHOT_FILE, parse } from "../lib/snapshot.ts";

const [command, before, after, ...flags] = process.argv.slice(2);
const isRef = (r?: string) => !!r && /^[\w./~^-]+$/.test(r) && !r.startsWith("-");
if (command !== "apply" || !isRef(before) || !isRef(after)) {
  console.error("Usage: node app/cli/sync.ts apply <before-commit> <after-commit> [--dry-run]");
  process.exit(2);
}
const dryRun = flags.includes("--dry-run");
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

// -z output: status \0 path \0 status \0 path ...
const parts = git("diff", "--name-status", "--no-renames", "-z", before, after, "--", "stores/").split("\0").filter(Boolean);
const byShop = new Map<string, ChangeItem[]>();
const notes: string[] = [];
let ok = true;
for (let i = 0; i < parts.length; i += 2) {
  const [status, path] = [parts[i], parts[i + 1]];
  const shop = SNAPSHOT_FILE.exec(path)?.[1];
  if (!shop) {
    notes.push(`${path}: not a snapshot record`);
    continue;
  }
  if (status === "D") {
    notes.push(`${path}: removed from the snapshot only; deletes are never applied`);
    continue;
  }
  try {
    const head = parse(git("show", `${after}:${path}`));
    const base = status === "A" ? undefined : parse(git("show", `${before}:${path}`)).entry;
    const item = buildItem(`metaobject:${head.type}`, `Metaobjects · ${head.type}`, head.matchedOn, base, head.entry);
    if (typeof item === "string") notes.push(`${path}: ${item}`);
    else byShop.set(shop, [...(byShop.get(shop) ?? []), item]);
  } catch (e) {
    ok = false; // a file that can't be read is a change that didn't happen
    notes.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const reports: string[] = [];
for (const [shop, items] of byShop) {
  const changeSet = { version: 1 as const, id: `${before.slice(0, 7)}..${after.slice(0, 7)}`, createdAt: new Date().toISOString(), from: "git", to: shop, items, skipped: [] };
  const results = await applyChangeSet(changeSet, { dryRun });
  ok &&= results.every((r) => OK_OUTCOMES.includes(r.outcome));
  reports.push(renderReport(changeSet, results, dryRun));
}
if (notes.length) reports.push(["### Not applied", ...notes.map((n) => `- ${n}`)].join("\n"));
const report = reports.join("\n\n") || "No snapshot records changed.";

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
// A conflict or failure fails the run so it gets noticed.
process.exit(ok ? 0 : 1);
