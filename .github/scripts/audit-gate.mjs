// Security Audit gate: `npm audit`, judged against the base branch.
//
//   node .github/scripts/audit-gate.mjs [--base <sha>]
//
// With --base (pull requests and the merge queue) it fails only on advisories
// the change brings in. One that main already has is a warning: failing on it
// blocks every PR at once, the one that fixes it included in the pile-up.
// Without --base (push, nightly, dispatch) any advisory at the bar fails, so
// main itself still goes red.
//
// Bars: production dependencies at high, everything at critical.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

const BARS = [
  { name: "production, high", args: ["--omit=dev"], level: "high" },
  { name: "all, critical", args: [], level: "critical" },
];

/** Advisories at or above `level` in an `npm audit --json` report, by key. */
export function advisories(report, level) {
  // npm reports a registry or lockfile failure as JSON with no
  // `vulnerabilities`. Reading that as "clean" would open the gate.
  if (!report?.vulnerabilities || report.error) {
    const why = report?.error?.summary ?? report?.message ?? "no report";
    throw new Error(`npm audit did not produce a report: ${why}`);
  }
  const found = new Map();
  for (const vuln of Object.values(report.vulnerabilities)) {
    for (const via of vuln.via) {
      if (typeof via === "string") continue; // reached through another package
      if (!(RANK[via.severity] >= RANK[level])) continue;
      const line = `${via.name} ${via.range} (${via.severity}): ${via.title} ${via.url}`;
      found.set(`${via.name} ${via.url}`, line);
    }
  }
  return found;
}

/** Split head's advisories into those the change adds and those base has. */
export function compare(head, base) {
  const added = [];
  const existing = [];
  for (const [key, line] of head)
    (base?.has(key) ? existing : added).push(line);
  return { added, existing };
}

function audit(cwd, bar) {
  const run = spawnSync(
    "npm",
    ["audit", "--json", "--package-lock-only", ...bar.args],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    throw new Error(`npm audit printed no JSON: ${run.stderr || run.error}`);
  }
  return advisories(report, bar.level);
}

function checkoutLockfile(sha) {
  const dir = mkdtempSync(join(tmpdir(), "audit-base-"));
  for (const file of ["package.json", "package-lock.json"])
    writeFileSync(
      join(dir, file),
      execFileSync("git", ["show", `${sha}:${file}`], {
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  return dir;
}

function main(argv) {
  const at = argv.indexOf("--base");
  const sha = at === -1 ? "" : argv[at + 1];
  if (at !== -1 && !sha) throw new Error("--base needs a commit");
  const baseDir = sha ? checkoutLockfile(sha) : null;
  let failed = false;
  try {
    for (const bar of BARS) {
      const { added, existing } = compare(
        audit(process.cwd(), bar),
        baseDir && audit(baseDir, bar),
      );
      for (const line of existing)
        console.log(`::warning title=Already on the base branch::${line}`);
      for (const line of added)
        console.log(`::error title=Security advisory::${line}`);
      console.log(
        `${bar.name}: ${added.length} blocking, ${existing.length} already on base`,
      );
      failed ||= added.length > 0;
    }
  } finally {
    if (baseDir) rmSync(baseDir, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main(process.argv.slice(2));
