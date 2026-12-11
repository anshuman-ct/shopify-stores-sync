// Applies what a merge changed in the repo's store snapshots (stores/<shop>.json) to each
// store, record by record. Run by the GitHub workflow on push to main, or locally (needs
// STORES, SHOPIFY_API_KEY and SHOPIFY_API_SECRET in the environment):
//   node --env-file=.env app/cli/sync.ts apply <before-commit> <after-commit> [--dry-run]
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { OK_OUTCOMES, applyChangeSet, renderReport, sectionMeta } from "../lib/apply.server.ts";
import { buildItem, type ChangeItem } from "../lib/changeset.ts";
import { SNAPSHOT_FILE, parseSnapshot, sameRecord, toEntry, withoutDetails, type Snapshot } from "../lib/snapshot.ts";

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
    notes.push(`${path}: ignored (not a store snapshot file)`);
    continue;
  }
  if (status === "D") {
    notes.push(`${path}: snapshot removed; nothing applied (deletes are never applied)`);
    continue;
  }
  try {
    const head = parseSnapshot(git("show", `${after}:${path}`));
    const base: Snapshot = status === "A" ? {} : parseSnapshot(git("show", `${before}:${path}`));
    const items: ChangeItem[] = [];
    for (const [section, records] of Object.entries(head)) {
      for (const [key, record] of Object.entries(records)) {
        const old = base[section]?.[key];
        if (sameRecord(withoutDetails(old), withoutDetails(record))) continue; // IDs and timestamps alone aren't a change to apply
        const item = buildItem(section, sectionMeta(section).label, record.matchedOn, old && toEntry(key, old), toEntry(key, record));
        if (typeof item === "string") notes.push(`${section} · ${key}: ${item}`);
        else items.push(item);
      }
    }
    for (const [section, records] of Object.entries(base)) {
      for (const key of Object.keys(records)) {
        if (!head[section]?.[key]) notes.push(`${section} · ${key}: removed from the snapshot only; deletes are never applied`);
      }
    }
    if (items.length) byShop.set(shop, items);
  } catch (e) {
    ok = false; // a snapshot that can't be read is a change that didn't happen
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
// A conflict or failure fails the run so it gets noticed. exitCode, not exit(): exit() can cut off a long report.
process.exitCode = ok ? 0 : 1;
