/**
 * docker/supervise.sh — the container's main process. Talon exits 75 to
 * be started again in place; any other exit, or a `docker stop`, ends it.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SUPERVISE = resolve(import.meta.dirname, "../../docker/supervise.sh");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake Talon: logs each start, then exits with the next listed code. */
function fakeTalon(
  codes: number[],
  sleepFirst = false,
): { script: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "talon-supervise-"));
  dirs.push(dir);
  const log = join(dir, "starts");
  const script = join(dir, "talon.mjs");
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
let n = 0; try { n = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).length; } catch {}
appendFileSync(${JSON.stringify(log)}, process.env.TALON_SUPERVISED + "\\n");
const codes = ${JSON.stringify(codes)};
process.on("SIGTERM", () => process.exit(75));
if (${sleepFirst} && n === 0) setInterval(() => {}, 1000);
else process.exit(codes[n] ?? 0);
`,
  );
  return { script, log };
}

function run(script: string) {
  const child = spawn("sh", [SUPERVISE, process.execPath, script], {
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((r) =>
    child.on("exit", (code) => r(code)),
  );
  return { child, exited };
}

const starts = (log: string) =>
  readFileSync(log, "utf8").split("\n").filter(Boolean);

describe.skipIf(process.platform === "win32")("docker/supervise.sh", () => {
  it("starts Talon again after exit 75, then passes on the final exit", async () => {
    const { script, log } = fakeTalon([75, 75, 0]);
    expect(await run(script).exited).toBe(0);
    expect(starts(log)).toEqual(["1", "1", "1"]);
  });

  it("ends on any other exit code", async () => {
    const { script, log } = fakeTalon([3]);
    expect(await run(script).exited).toBe(3);
    expect(starts(log)).toHaveLength(1);
  });

  it("passes docker stop's SIGTERM on and doesn't restart after it", async () => {
    const { script, log } = fakeTalon([], true);
    const { child, exited } = run(script);
    await expect
      .poll(() => {
        try {
          return starts(log).length;
        } catch {
          return 0;
        }
      })
      .toBe(1);
    child.kill("SIGTERM");
    expect(await exited).toBe(75);
    expect(starts(log)).toHaveLength(1);
  });
});
