/**
 * A live agent's scratch dir must survive age-based /tmp sweepers.
 *
 * Production (12 Dec, 06:40Z): the host's disk-autoclean cron ran
 * `find /tmp -maxdepth 1 -type d -name 'talon-*' -mmin +120 -exec rm -rf`.
 * No agent had been spawned for 2h, so `/tmp/talon-agents` itself looked
 * stale, and the sweep deleted it with three running agents' scratch dirs
 * inside ("My /tmp scratch dir was wiped by something else at about
 * 06:50Z"). `isStale` below is that sweeper's test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

const {
  agentScratchDir,
  keepScratchAlive,
  openScratch,
  setScratchRootForTest,
} = await import("../core/agents/scratch.js");

const HOUR = 60 * 60_000;

/** What `find -mmin +120` sees: modified more than two hours ago. */
function isStale(path: string): boolean {
  return Date.now() - statSync(path).mtimeMs > 2 * HOUR;
}

async function age(path: string, ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  await utimes(path, then, then);
}

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "scratch-keepalive-"));
  root = join(base, "talon-agents");
  await mkdir(root);
  setScratchRootForTest(root);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("scratch dir liveness", () => {
  it("a resumed run's scratch dir and root stop looking stale on open", async () => {
    const dir = agentScratchDir("agt_resumed");
    await mkdir(dir);
    await age(dir, 3 * HOUR);
    await age(root, 3 * HOUR);
    expect(isStale(root)).toBe(true);

    await openScratch("agt_resumed");
    expect(isStale(root)).toBe(false);
    expect(isStale(dir)).toBe(false);
  });

  it("keeps a live agent's dir and the root fresh while the run goes on", async () => {
    const dir = (await openScratch("agt_live")) as string;
    const stop = keepScratchAlive("agt_live", 20);
    try {
      // Two quiet hours later, as far as the sweeper can tell…
      await age(dir, 3 * HOUR);
      await age(root, 3 * HOUR);
      // …the next keep-alive tick puts both back inside its window.
      await vi.waitFor(() => {
        expect(isStale(root)).toBe(false);
        expect(isStale(dir)).toBe(false);
      });
    } finally {
      stop();
    }
  });

  it("re-creates the dir when a sweeper removed it anyway", async () => {
    const dir = (await openScratch("agt_swept")) as string;
    const stop = keepScratchAlive("agt_swept", 20);
    try {
      await rm(root, { recursive: true, force: true });
      await vi.waitFor(() => expect(existsSync(dir)).toBe(true));
    } finally {
      stop();
    }
  });

  it("stops when the run ends", async () => {
    const dir = (await openScratch("agt_done")) as string;
    const stop = keepScratchAlive("agt_done", 20);
    stop();
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(dir)).toBe(false);
  });
});
