/**
 * Kimi Code subscription quota windows for `/usage`, `/status`, `plan_usage`
 * and the plan-aware router.
 *
 * The CLI's TUI `/usage` reads the managed account's quota from the Kimi
 * Code API, but prompt mode would send `/usage` to the model and ACP's
 * `/usage` is session tokens only. The CLI's own local server does expose
 * the same read: `kimi web --json` starts it on loopback and prints one
 * ready line (`{"origin": "http://127.0.0.1:<port>", "token": …}`), and
 * `GET /api/v1/oauth/usage` answers with the account quota:
 *
 *   {"code": 0, "msg": "success", "data": {"kind": "ok", "quota": {
 *     "usages": {
 *       "limit5h":    {"usedRatio": 0.4, "resetAt": "2026-11-28T23:00:00Z"},
 *       "limit7d":    {"usedRatio": 0.1, "resetAt": "…"},
 *       "monthTotal": {"usedRatio": 0.3, "resetAt": "…"},
 *       "monthCode":  {"usedRatio": 0.3, "resetAt": "…"}},
 *     "extraUsage": null}}}
 *
 * or `{"kind": "error", "status": 401, "message": …}` when the login is
 * rejected. Going through the CLI keeps the OAuth token entirely inside
 * it: the CLI refreshes it, calls Kimi, and hands back only ratios. The
 * bearer token Talon sees is the server's own ephemeral, in-memory one
 * (`--json` mints it per run), valid only for that loopback server, which
 * is torn down as soon as the read returns. It is never logged or kept.
 *
 * A read is a node start-up plus an account round-trip (~2-3 s), so it is
 * cached for a few minutes, concurrent callers share one spawn, and a
 * failed read backs off before trying again. Everything degrades to the
 * last good value or `undefined` — never a throw — so `/status` and the
 * router fall through to the local-budget ledger.
 */

import { spawn } from "node:child_process";
import { logDebug, logWarn } from "../../util/log.js";
import type {
  PlanUsage,
  PlanWindow,
} from "../../core/agent-runtime/capabilities.js";
import { KIMI_KILL_GRACE_MS, KIMI_RUN_LABEL_ENV } from "./constants.js";
import { kimiBinary } from "./state.js";

/** argv for an ephemeral, loopback-only local server on a free port. */
export const KIMI_USAGE_SERVER_ARGS: readonly string[] = [
  "web",
  "--json",
  "--no-open",
  "--port",
  "0",
];
/** Path of the usage read on the local server. */
const KIMI_USAGE_PATH = "/api/v1/oauth/usage";
/** Orphan-sweep label carried by the usage server process. */
const KIMI_USAGE_RUN_LABEL = "kimi-plan-usage";

const RUN_TIMEOUT_MS = 25_000;
const CACHE_TTL_MS = 3 * 60_000;
/** After a failed read, how long to wait before spawning `kimi` again. */
const FAILURE_BACKOFF_MS = 60_000;
/** The ready line is one short JSON object; anything past this is not it. */
const MAX_READY_BYTES = 16 * 1024;

// ── Parsing ─────────────────────────────────────────────────────────────────

/** The quota entries the API reports, in display order, with their labels. */
const WINDOWS: ReadonlyArray<{ key: string; label: string; period?: string }> =
  [
    { key: "limit5h", label: "5h", period: "5h" },
    { key: "limit7d", label: "7d", period: "7d" },
    { key: "monthTotal", label: "month", period: "month" },
    // No period: `/status` labels a row by its period, and this one must
    // read apart from the total.
    { key: "monthCode", label: "month (code)" },
  ];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ratio(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** What one usage read said: windows, or why the account refused. */
export interface KimiUsageRead {
  usage?: PlanUsage;
  /** Set when the CLI's login was rejected (HTTP 401/403 upstream). */
  authFailure?: string;
  /** The answer was well-formed and lists no quota (no plan on the account). */
  noQuota?: true;
}

/**
 * Parse the local server's `/oauth/usage` answer — the `{code, data}`
 * envelope or the bare `{kind, quota}` result. Unknown or malformed
 * entries are skipped; `usage` is absent when nothing yields a window.
 */
export function parseKimiUsage(body: unknown): KimiUsageRead {
  const result = isRecord(body) && isRecord(body.data) ? body.data : body;
  if (!isRecord(result)) return {};
  if (result.kind === "error") {
    const status = typeof result.status === "number" ? result.status : 0;
    const message =
      typeof result.message === "string" ? result.message : "usage error";
    return status === 401 || status === 403
      ? { authFailure: `Kimi login rejected (${status}): ${message}` }
      : {};
  }
  const quota = isRecord(result.quota) ? result.quota : undefined;
  const usages = isRecord(quota?.usages) ? quota.usages : undefined;
  if (!usages) return {};
  if (Object.keys(usages).length === 0) return { noQuota: true };

  const windows: PlanWindow[] = [];
  let monthTotal: number | undefined;
  for (const { key, label, period } of WINDOWS) {
    const entry = usages[key];
    if (!isRecord(entry)) continue;
    const used = ratio(entry.usedRatio);
    if (used === undefined) continue;
    const percent = Math.max(0, Math.min(100, Math.round(used * 100)));
    // The code-only monthly quota usually mirrors the total; a second
    // identical row is noise, a different one is worth showing.
    if (key === "monthTotal") monthTotal = percent;
    if (key === "monthCode" && monthTotal === percent) continue;
    const resetAt = entry.resetAt;
    windows.push({
      label,
      percent,
      ...(period ? { period } : {}),
      ...(typeof resetAt === "string" && Number.isFinite(Date.parse(resetAt))
        ? { resetsAt: resetAt }
        : {}),
    });
  }
  return windows.length > 0
    ? { usage: { windows, fetchedAt: Date.now() } }
    : {};
}

/**
 * The server's ready line → where to reach it. Only a loopback `http`
 * origin is accepted, so a surprising answer can never send the bearer
 * token off the host.
 */
export function parseReadyLine(
  line: string,
): { origin: string; token: string } | undefined {
  let ready: unknown;
  try {
    ready = JSON.parse(line.trim());
  } catch {
    return undefined;
  }
  if (!isRecord(ready)) return undefined;
  const { origin, token } = ready;
  if (typeof origin !== "string" || typeof token !== "string" || !token)
    return undefined;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return undefined;
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "http:" || !loopback) return undefined;
  return { origin: url.origin, token };
}

// ── Running ─────────────────────────────────────────────────────────────────

export interface RunKimiUsageOptions {
  binary?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Start `kimi web --json` once, read the account quota off it, and tear
 * it down. Spawn error, timeout, a missing ready line or an unparseable
 * answer all resolve `{}`.
 */
export function runKimiUsage(
  options: RunKimiUsageOptions = {},
): Promise<KimiUsageRead> {
  const binary = options.binary ?? kimiBinary();
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let proc: ReturnType<typeof spawn>;
    const controller = new AbortController();

    const stop = () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null)
          proc.kill("SIGKILL");
      }, KIMI_KILL_GRACE_MS).unref?.();
    };
    const finish = (value: KimiUsageRead, why?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controller.abort();
      stop();
      if (why) logWarn("agent", `kimi usage: ${why}`);
      resolve(value);
    };

    try {
      proc = spawn(binary, [...KIMI_USAGE_SERVER_ARGS], {
        env: { ...process.env, [KIMI_RUN_LABEL_ENV]: KIMI_USAGE_RUN_LABEL },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      logWarn(
        "agent",
        `kimi usage: ${err instanceof Error ? err.message : String(err)}`,
      );
      resolve({});
      return;
    }

    const timer = setTimeout(
      () => finish({}, `timed out after ${timeoutMs}ms`),
      timeoutMs,
    );

    const read = async (origin: string, token: string) => {
      try {
        const res = await fetchImpl(`${origin}${KIMI_USAGE_PATH}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          finish({}, `local server answered HTTP ${res.status}`);
          return;
        }
        const parsed = parseKimiUsage(await res.json());
        finish(
          parsed,
          parsed.usage || parsed.authFailure || parsed.noQuota
            ? undefined
            : "no quota windows in answer",
        );
      } catch (err) {
        finish({}, err instanceof Error ? err.message : String(err));
      }
    };

    let started = false;
    proc.stdout?.setEncoding("utf-8");
    proc.stdout?.on("data", (chunk: string) => {
      if (started || stdout.length > MAX_READY_BYTES) return;
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      started = true;
      const ready = parseReadyLine(stdout.slice(0, newline));
      if (!ready) {
        finish({}, "unexpected ready line from `kimi web --json`");
        return;
      }
      void read(ready.origin, ready.token);
    });
    proc.stderr?.setEncoding("utf-8");
    proc.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-500);
    });
    proc.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // No `kimi` installed: nothing to report, nothing worth a warning.
        logDebug("agent", `kimi usage skipped: ${err.message}`);
        finish({});
        return;
      }
      finish({}, err.message);
    });
    proc.on("close", (code) => {
      const tail = stderr.trim().split("\n").pop() ?? "";
      finish({}, `server exited ${code}${tail ? `: ${tail}` : ""}`);
    });
  });
}

// ── Cache ───────────────────────────────────────────────────────────────────

let cache: { value: PlanUsage; fetchedAt: number } | undefined;
let authFailure: string | undefined;
let lastFailureAt: number | undefined;
let inFlight: Promise<KimiUsageRead> | undefined;

/**
 * Plan windows, cached for a few minutes with concurrent callers sharing
 * one spawn. A failed refresh serves the last good value (its `fetchedAt`
 * lets renderers age it) and is not retried for {@link FAILURE_BACKOFF_MS}.
 */
export async function getKimiPlanUsage(): Promise<PlanUsage | undefined> {
  const now = Date.now();
  if (cache && now - cache.fetchedAt < CACHE_TTL_MS) return cache.value;
  if (lastFailureAt !== undefined && now - lastFailureAt < FAILURE_BACKOFF_MS)
    return cache?.value;

  inFlight ??= runKimiUsage().finally(() => {
    inFlight = undefined;
  });
  const read = await inFlight;
  authFailure = read.authFailure;
  if (read.usage) {
    cache = { value: read.usage, fetchedAt: read.usage.fetchedAt };
    lastFailureAt = undefined;
  } else {
    lastFailureAt = Date.now();
  }
  return read.usage ?? cache?.value;
}

/** Why the last read says the login is rejected, if it did. */
export function getKimiAuthFailure(): string | undefined {
  return authFailure;
}

/** Drop the cached reading — backend cleanup and test isolation. */
export function resetKimiPlanUsage(): void {
  cache = undefined;
  authFailure = undefined;
  lastFailureAt = undefined;
  inFlight = undefined;
}
