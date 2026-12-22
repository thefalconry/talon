/**
 * Scratch — a private temp directory per sub-agent.
 *
 * Every agent gets `/tmp/talon-agents/<id>/` (under `os.tmpdir()`), created
 * when its run starts and exported as `TMPDIR` / `TMP` / `TEMP` to the
 * backend run (`OneShotAgentParams.env`), so its shells and tools write
 * their temporary files somewhere no other agent is writing. The directory
 * is named in the agent's system prompt too, for backends that cannot take
 * a per-run environment.
 *
 * Lifecycle: kept across a daemon restart (a resumed agent finds its files
 * where it left them), removed when the agent settles `done`, and **kept**
 * on any other terminal state so whoever picks up a failed, killed or
 * timed-out run can inspect what it left behind.
 *
 * Liveness: /tmp has age-based sweepers that know nothing about agents —
 * systemd-tmpfiles, and on the production host a disk-autoclean cron that
 * removes `/tmp/talon-*` directories not modified for 2h. A directory's
 * mtime only moves when an entry directly in it is added or removed, so
 * `/tmp/talon-agents` read as stale whenever no agent had been spawned for
 * 2h, and on 12 Dec 06:40Z the sweep deleted it with three running agents'
 * scratch dirs inside. While a run is live, {@link keepScratchAlive} now
 * touches the root and the agent's dir well inside any such window, and
 * re-creates them if something removed them anyway, so the TMPDIR the run
 * was given keeps existing.
 */

import { mkdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logWarn } from "../../util/log.js";
import type { AgentState } from "./types.js";

/** Root of every agent's scratch dir. Overridable for tests. */
const root: { dir: string } = { dir: join(tmpdir(), "talon-agents") };

export function setScratchRootForTest(dir: string): void {
  root.dir = dir;
}

/**
 * How often a live agent's scratch dir (and the root) is touched. Far inside
 * the shortest age gate seen on a sweeper (2h).
 */
const SCRATCH_TOUCH_MS = 10 * 60_000;

/** Absolute path of an agent's scratch dir (whether or not it exists). */
export function agentScratchDir(agentId: string): string {
  return join(root.dir, agentId);
}

/** The env a run with this scratch dir is given. */
export function scratchEnv(dir: string): Record<string, string> {
  return { TMPDIR: dir, TMP: dir, TEMP: dir };
}

/**
 * Create (or reuse, on resume) the agent's scratch dir. Returns its path,
 * or `undefined` when it could not be created — a run is never refused for
 * want of a temp dir; it just shares the system one.
 */
export async function openScratch(
  agentId: string,
): Promise<string | undefined> {
  const dir = agentScratchDir(agentId);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // `mkdir -p` of an existing dir leaves its mtime alone: a resumed run
    // must not start out looking stale to a sweeper.
    await touch(dir);
    return dir;
  } catch (err) {
    logWarn(
      "agents",
      `could not create scratch dir ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * Clean up after a settled agent: removed on `done`, kept otherwise.
 * Returns whether the directory was removed. Never throws.
 */
export async function closeScratch(
  agentId: string,
  state: AgentState,
): Promise<boolean> {
  if (state !== "done") return false;
  try {
    await rm(agentScratchDir(agentId), { recursive: true, force: true });
    return true;
  } catch (err) {
    logWarn(
      "agents",
      `could not remove scratch dir for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Bump a directory's (and the root's) times; false when it is missing. */
async function touch(dir: string): Promise<boolean> {
  const now = new Date();
  try {
    await utimes(dir, now, now);
    await utimes(root.dir, now, now);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep a live agent's scratch dir from looking abandoned: touch it and the
 * root every {@link SCRATCH_TOUCH_MS}, and re-create it (empty, with a
 * warning) if something outside Talon deleted it. Returns the stop function;
 * call it when the run ends. The timer never holds the process open.
 */
export function keepScratchAlive(
  agentId: string,
  intervalMs = SCRATCH_TOUCH_MS,
): () => void {
  const dir = agentScratchDir(agentId);
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (await touch(dir)) return;
      logWarn(
        "agents",
        `scratch dir ${dir} of live agent ${agentId} was removed by ` +
          `something outside Talon (a /tmp sweeper?) — re-creating it`,
      );
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await touch(dir);
      } catch {
        /* reported above; the next tick tries again */
      }
    })().finally(() => {
      busy = false;
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
