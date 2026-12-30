/**
 * Kimi plan usage — the quota read off `kimi web --json`'s local server,
 * parsed into the shared `PlanUsage` shape through a cached, coalesced
 * spawn that never throws. The real CLI and network are never touched:
 * the child is a fake and `fetch` is injected.
 */

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logWarn,
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

class FakeStream extends EventEmitter {
  setEncoding(): void {}
}

class FakeChild extends EventEmitter {
  stdout = new FakeStream();
  stderr = new FakeStream();
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: string[] = [];
  /** Ignore SIGTERM, for the SIGKILL escalation path. */
  stubborn = false;
  kill(signal: string): boolean {
    this.signals.push(signal);
    if (this.stubborn && signal === "SIGTERM") return true;
    this.signalCode = signal;
    this.emit("close", null);
    return true;
  }
}

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});

interface Script {
  /** First stdout line; omitted → the server never becomes ready. */
  ready?: string;
  /** Exit straight away with this code instead of serving. */
  exit?: number;
  stderr?: string;
  error?: string;
  errorCode?: string;
  stubborn?: boolean;
}

let children: FakeChild[] = [];

function scripted(script: Script) {
  spawnMock.mockImplementation(() => {
    const child = new FakeChild();
    child.stubborn = script.stubborn ?? false;
    children.push(child);
    setTimeout(() => {
      if (script.error) {
        const err = Object.assign(new Error(script.error), {
          code: script.errorCode,
        });
        child.emit("error", err);
        return;
      }
      if (script.stderr) child.stderr.emit("data", script.stderr);
      if (script.exit !== undefined) {
        child.exitCode = script.exit;
        child.emit("close", script.exit);
        return;
      }
      if (script.ready !== undefined) child.stdout.emit("data", script.ready);
    }, 1);
    return child;
  });
}

const PLACEHOLDER = "local-server-placeholder";
const READY = `${JSON.stringify({
  origin: "http://127.0.0.1:40123",
  ws_url: "ws://127.0.0.1:40123/api/v1/ws",
  token: PLACEHOLDER,
  kimi_agent_protocol_version: "1.0.0",
})}\n`;

/** Hand-built answer in the shape the local server returns. */
function envelope(data: unknown) {
  return { code: 0, msg: "success", data, request_id: "req-1" };
}
const QUOTA = envelope({
  kind: "ok",
  quota: {
    usages: {
      limit5h: { usedRatio: 0.42, resetAt: "2026-11-28T23:00:00Z" },
      limit7d: { usedRatio: 0.1, resetAt: "2026-12-02T00:00:00Z" },
      monthTotal: { usedRatio: 0.3252, resetAt: "2026-12-12T00:00:00Z" },
      monthCode: { usedRatio: 0.3252, resetAt: "2026-12-12T00:00:00Z" },
    },
    extraUsage: null,
  },
});

function fetchReturning(body: unknown, status = 200) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

const {
  parseKimiUsage,
  parseReadyLine,
  runKimiUsage,
  getKimiPlanUsage,
  getKimiAuthFailure,
  resetKimiPlanUsage,
  KIMI_USAGE_SERVER_ARGS,
} = await import("../backend/kimi/plan-usage.js");
const { KIMI_RUN_LABEL_ENV } = await import("../backend/kimi/constants.js");
const { headroomFromPlan } =
  await import("../core/engine/backend-router/headroom.js");

beforeEach(() => {
  resetKimiPlanUsage();
  spawnMock.mockReset();
  logWarn.mockReset();
  children = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("parseKimiUsage", () => {
  it("maps the quota entries to percent-used windows in 5h/7d/month order", () => {
    const { usage, authFailure } = parseKimiUsage(QUOTA);
    expect(authFailure).toBeUndefined();
    expect(usage?.windows).toEqual([
      {
        label: "5h",
        period: "5h",
        percent: 42,
        resetsAt: "2026-11-28T23:00:00Z",
      },
      {
        label: "7d",
        period: "7d",
        percent: 10,
        resetsAt: "2026-12-02T00:00:00Z",
      },
      {
        label: "month",
        period: "month",
        percent: 33,
        resetsAt: "2026-12-12T00:00:00Z",
      },
    ]);
  });

  it("keeps the code-only monthly quota when it differs from the total", () => {
    const { usage } = parseKimiUsage({
      kind: "ok",
      quota: {
        usages: {
          monthTotal: { usedRatio: 0.2 },
          monthCode: { usedRatio: "0.5" },
        },
      },
    });
    expect(usage?.windows.map((w) => [w.label, w.percent])).toEqual([
      ["month", 20],
      ["month (code)", 50],
    ]);
    // No period, so `/status` labels it apart from the total.
    expect(usage?.windows[1]?.period).toBeUndefined();
  });

  it("clamps out-of-range ratios and drops an unparseable reset", () => {
    const { usage } = parseKimiUsage({
      kind: "ok",
      quota: {
        usages: {
          limit5h: { usedRatio: 1.7, resetAt: "soon" },
          limit7d: { usedRatio: -0.2 },
        },
      },
    });
    expect(usage?.windows).toEqual([
      { label: "5h", period: "5h", percent: 100 },
      { label: "7d", period: "7d", percent: 0 },
    ]);
  });

  it("skips malformed entries and yields nothing when none parse", () => {
    expect(
      parseKimiUsage({
        kind: "ok",
        quota: { usages: { limit5h: { usedRatio: "n/a" }, limit7d: 3 } },
      }),
    ).toEqual({});
    expect(parseKimiUsage(null)).toEqual({});
    expect(parseKimiUsage("nope")).toEqual({});
    expect(parseKimiUsage(envelope({ kind: "ok" }))).toEqual({});
  });

  it("tells an account with no quota from an answer it can't read", () => {
    const none = envelope({
      kind: "ok",
      quota: { usages: {}, extraUsage: null },
    });
    expect(parseKimiUsage(none)).toEqual({ noQuota: true });
  });

  it("reports a rejected login as an auth failure", () => {
    const read = parseKimiUsage(
      envelope({
        kind: "error",
        status: 401,
        message: "Authorization failed.",
      }),
    );
    expect(read.usage).toBeUndefined();
    expect(read.authFailure).toMatch(/401.*Authorization failed/);
  });

  it("treats other errors as unmeasured, not as an auth failure", () => {
    expect(
      parseKimiUsage(
        envelope({ kind: "error", status: 404, message: "not available" }),
      ),
    ).toEqual({});
    expect(
      parseKimiUsage(envelope({ kind: "error", message: "timed out" })),
    ).toEqual({});
  });

  it("feeds the router: headroom is the tightest window's remainder", () => {
    const { usage } = parseKimiUsage(QUOTA);
    const headroom = headroomFromPlan("kimi", "Kimi", usage);
    expect(headroom?.source).toBe("plan");
    expect(headroom?.headroom).toBeCloseTo(0.58, 5);
  });
});

describe("parseReadyLine", () => {
  it("accepts a loopback http origin", () => {
    expect(parseReadyLine(READY)).toEqual({
      origin: "http://127.0.0.1:40123",
      token: PLACEHOLDER,
    });
  });

  it("refuses anything that is not loopback http, or not the ready line", () => {
    const line = (origin: string) =>
      JSON.stringify({ origin, token: PLACEHOLDER });
    expect(parseReadyLine(line("http://example.com:1"))).toBeUndefined();
    expect(parseReadyLine(line("https://127.0.0.1:1"))).toBeUndefined();
    expect(parseReadyLine(line("not a url"))).toBeUndefined();
    expect(
      parseReadyLine(JSON.stringify({ origin: "http://127.0.0.1:1" })),
    ).toBeUndefined();
    expect(parseReadyLine("Server listening")).toBeUndefined();
  });
});

describe("runKimiUsage", () => {
  it("starts an ephemeral local server, reads the quota, and stops it", async () => {
    scripted({ ready: READY });
    const fetchImpl = fetchReturning(QUOTA);
    const read = await runKimiUsage({ binary: "/opt/kimi", fetchImpl });
    expect(read.usage?.windows).toHaveLength(3);

    const [bin, args, opts] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { shell?: boolean; env?: NodeJS.ProcessEnv },
    ];
    expect(bin).toBe("/opt/kimi");
    expect(args).toEqual([...KIMI_USAGE_SERVER_ARGS]);
    expect(args).toEqual(["web", "--json", "--no-open", "--port", "0"]);
    expect(opts.shell).toBeFalsy();
    expect(opts.env?.[KIMI_RUN_LABEL_ENV]).toBe("kimi-plan-usage");

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://127.0.0.1:40123/api/v1/oauth/usage");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${PLACEHOLDER}`,
    );
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
    // The server's token never reaches a log line.
    for (const call of logWarn.mock.calls)
      expect(JSON.stringify(call)).not.toContain(PLACEHOLDER);
  });

  it("handles a ready line split across chunks", async () => {
    spawnMock.mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      setTimeout(() => {
        child.stdout.emit("data", READY.slice(0, 20));
        child.stdout.emit("data", READY.slice(20));
      }, 1);
      return child;
    });
    const read = await runKimiUsage({ fetchImpl: fetchReturning(QUOTA) });
    expect(read.usage?.windows).toHaveLength(3);
  });

  it("passes an auth failure through", async () => {
    scripted({ ready: READY });
    const read = await runKimiUsage({
      fetchImpl: fetchReturning(
        envelope({ kind: "error", status: 401, message: "expired" }),
      ),
    });
    expect(read.authFailure).toContain("401");
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
  });

  it("resolves empty when the local server answers non-2xx", async () => {
    scripted({ ready: READY });
    const read = await runKimiUsage({ fetchImpl: fetchReturning({}, 500) });
    expect(read).toEqual({});
    expect(logWarn).toHaveBeenCalledWith(
      "agent",
      expect.stringContaining("HTTP 500"),
    );
  });

  it("resolves empty when the ready line is not a loopback origin", async () => {
    scripted({
      ready: `${JSON.stringify({ origin: "http://10.0.0.5:1", token: "t" })}\n`,
    });
    const fetchImpl = fetchReturning(QUOTA);
    await expect(runKimiUsage({ fetchImpl })).resolves.toEqual({});
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
  });

  it("resolves empty when the server exits before it is ready", async () => {
    scripted({ exit: 1, stderr: "config.toml invalid\n" });
    await expect(
      runKimiUsage({ fetchImpl: fetchReturning(QUOTA) }),
    ).resolves.toEqual({});
    expect(logWarn).toHaveBeenCalledWith(
      "agent",
      expect.stringContaining("exited 1: config.toml invalid"),
    );
  });

  it("is quiet when kimi is not installed", async () => {
    scripted({ error: "spawn kimi ENOENT", errorCode: "ENOENT" });
    await expect(
      runKimiUsage({ fetchImpl: fetchReturning(QUOTA) }),
    ).resolves.toEqual({});
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("times out a server that never becomes ready, escalating to SIGKILL", async () => {
    vi.useFakeTimers();
    scripted({ stubborn: true });
    const pending = runKimiUsage({
      timeoutMs: 500,
      fetchImpl: fetchReturning(QUOTA),
    });
    await vi.advanceTimersByTimeAsync(501);
    await expect(pending).resolves.toEqual({});
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("getKimiPlanUsage", () => {
  it("coalesces concurrent callers into one spawn", async () => {
    scripted({ ready: READY });
    vi.stubGlobal("fetch", fetchReturning(QUOTA));
    const [a, b] = await Promise.all([getKimiPlanUsage(), getKimiPlanUsage()]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(a?.windows[0]?.percent).toBe(42);
  });

  it("caches, keeps the last good value through a failure, and backs off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    scripted({ ready: READY });
    vi.stubGlobal("fetch", fetchReturning(QUOTA));
    const good = await getKimiPlanUsage();
    vi.setSystemTime(Date.now() + 60_000);
    await expect(getKimiPlanUsage()).resolves.toBe(good);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 3 * 60_000);
    scripted({ exit: 1 });
    await expect(getKimiPlanUsage()).resolves.toBe(good);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 30_000);
    await expect(getKimiPlanUsage()).resolves.toBe(good);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 31_000);
    scripted({ ready: READY });
    const fresh = await getKimiPlanUsage();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(fresh).not.toBe(good);
  });

  it("records and clears the auth failure", async () => {
    scripted({ ready: READY });
    vi.stubGlobal(
      "fetch",
      fetchReturning(envelope({ kind: "error", status: 401, message: "x" })),
    );
    await expect(getKimiPlanUsage()).resolves.toBeUndefined();
    expect(getKimiAuthFailure()).toContain("401");
    resetKimiPlanUsage();
    vi.stubGlobal("fetch", fetchReturning(QUOTA));
    await getKimiPlanUsage();
    expect(getKimiAuthFailure()).toBeUndefined();
  });
});
