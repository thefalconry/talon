/**
 * `/update latest` — argument parsing, the release check, TrueNAS over a
 * fake JSON-RPC socket, and which path each install shape takes.
 */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Rpc = { id: number; method: string; params: unknown[] };
const rpc: Rpc[] = [];
let answer: (call: Rpc) => { result?: unknown; error?: unknown };
let lastUrl = "";
let lastOptions: Record<string, unknown> = {};

vi.mock("ws", () => ({
  default: class FakeSocket extends EventEmitter {
    constructor(url: string, options: Record<string, unknown>) {
      super();
      lastUrl = url;
      lastOptions = options;
      queueMicrotask(() => this.emit("open"));
    }
    send(raw: string) {
      const call = JSON.parse(raw) as Rpc;
      rpc.push(call);
      const reply = answer(call);
      queueMicrotask(() =>
        this.emit(
          "message",
          JSON.stringify({ jsonrpc: "2.0", id: call.id, ...reply }),
        ),
      );
    }
    close() {}
  },
}));

const latestRelease = vi.fn(async () => "5.42.0");
vi.mock("../core/update/release.js", async (orig) => ({
  ...(await orig<typeof import("../core/update/release.js")>()),
  latestReleaseVersion: () => latestRelease(),
}));
vi.mock("../util/version.js", () => ({ talonVersion: () => "5.41.2" }));
const inContainer = vi.fn(() => true);
vi.mock("../core/layout/persistence.js", () => ({
  inContainer: () => inContainer(),
}));
const hasSocket = vi.fn(() => false);
const dockerUpdate = vi.fn(async () => "handoff" as const);
vi.mock("../core/update/docker.js", () => ({
  hasDockerSocket: () => hasSocket(),
  updateDockerContainer: (...a: unknown[]) => dockerUpdate(...(a as [])),
}));
const repoRoot = vi.hoisted(() => vi.fn<() => string | null>(() => null));
vi.mock("../core/update/self-update.js", () => ({ getRepoRoot: repoRoot }));

import {
  detectInstall,
  defaultUpdateTarget,
  parseUpdateArgs,
  trueNasSettings,
  updateToLatest,
} from "../core/update/latest.js";
import { isNewerVersion } from "../core/update/release.js";
import { trueNasSocketUrl } from "../core/update/truenas.js";

const TRUENAS = { url: "https://nas.lan", apiKey: "1-abc", app: "talon" };

function okTrueNas(call: Rpc) {
  switch (call.method) {
    case "auth.login_ex":
      return { result: { response_type: "SUCCESS" } };
    case "app.query":
      return { result: [{ name: "talon", state: "RUNNING" }] };
    case "app.pull_images":
      return { result: 41 };
    case "core.get_jobs":
      return { result: [{ id: 41, state: "SUCCESS" }] };
    case "app.redeploy":
      return { result: 42 };
    default:
      return { error: { code: -32601, message: "Method not found" } };
  }
}

const hooks = () => {
  const said: string[] = [];
  return {
    said,
    say: (t: string) => void said.push(t),
    beforeRestart: vi.fn(),
  };
};

beforeEach(() => {
  rpc.length = 0;
  answer = okTrueNas;
  inContainer.mockReturnValue(true);
  hasSocket.mockReturnValue(false);
  latestRelease.mockResolvedValue("5.42.0");
  dockerUpdate.mockClear();
});

describe("parseUpdateArgs", () => {
  it("means dev unless latest is named, and reads force either way", () => {
    expect(parseUpdateArgs("")).toEqual({ target: "dev", force: false });
    expect(parseUpdateArgs("dev --force")).toEqual({
      target: "dev",
      force: true,
    });
    expect(parseUpdateArgs("LATEST")).toEqual({
      target: "latest",
      force: false,
    });
    expect(parseUpdateArgs("latest force")).toEqual({
      target: "latest",
      force: true,
    });
  });
});

describe("defaultUpdateTarget", () => {
  it("is dev only on a developer build in a git checkout", () => {
    repoRoot.mockReturnValue("/src/talon");
    expect(defaultUpdateTarget({ devBuild: true })).toBe("dev");
    expect(defaultUpdateTarget({ devBuild: false })).toBe("latest");
    repoRoot.mockReturnValue(null);
    expect(defaultUpdateTarget({ devBuild: true })).toBe("latest");
  });

  it("fills a bare /update but never overrides a named target", () => {
    expect(parseUpdateArgs("", "latest").target).toBe("latest");
    expect(parseUpdateArgs("force", "latest")).toEqual({
      target: "latest",
      force: true,
    });
    expect(parseUpdateArgs("dev", "latest").target).toBe("dev");
  });
});

describe("release versions", () => {
  it("compares semver numerically", () => {
    expect(isNewerVersion("5.42.0", "5.41.2")).toBe(true);
    expect(isNewerVersion("5.41.10", "5.41.9")).toBe(true);
    expect(isNewerVersion("5.41.2", "5.41.2")).toBe(false);
    expect(isNewerVersion("5.40.9", "5.41.0")).toBe(false);
  });
});

describe("TrueNAS settings", () => {
  it("reads the app's environment when the config has none", () => {
    expect(
      trueNasSettings(
        {},
        {
          TALON_TRUENAS_URL: "https://nas.lan",
          TALON_TRUENAS_API_KEY: "1-abc",
          TALON_TRUENAS_VERIFY_TLS: "false",
        },
      ),
    ).toEqual({ url: "https://nas.lan", apiKey: "1-abc", verifyTls: false });
    expect(
      trueNasSettings({}, { TALON_TRUENAS_URL: "https://nas.lan" }),
    ).toBeNull();
  });

  it("speaks wss to /api/current and refuses plain http", () => {
    expect(trueNasSocketUrl("nas.lan")).toBe("wss://nas.lan/api/current");
    expect(trueNasSocketUrl("https://nas.lan:8443/")).toBe(
      "wss://nas.lan:8443/api/current",
    );
    expect(() => trueNasSocketUrl("http://nas.lan")).toThrow(/https/);
  });
});

describe("detectInstall", () => {
  it("picks TrueNAS, then a Docker socket, then a bare container", () => {
    expect(detectInstall({ update: { truenas: TRUENAS } }).kind).toBe(
      "truenas",
    );
    hasSocket.mockReturnValue(true);
    expect(detectInstall({}).kind).toBe("docker");
    hasSocket.mockReturnValue(false);
    expect(detectInstall({}).kind).toBe("container");
  });
});

describe("updateToLatest", () => {
  it("pulls through TrueNAS, then hands the redeploy over", async () => {
    const h = hooks();
    const outcome = await updateToLatest(
      { update: { truenas: TRUENAS } },
      false,
      h,
    );

    expect(outcome).toBe("handoff");
    expect(lastUrl).toBe("wss://nas.lan/api/current");
    expect(lastOptions.rejectUnauthorized).toBe(true);
    expect(rpc.map((c) => c.method)).toEqual([
      "auth.login_ex",
      "app.query",
      "app.pull_images",
      "core.get_jobs",
      "app.redeploy",
    ]);
    expect(rpc[0]!.params).toEqual([
      {
        mechanism: "API_KEY_PLAIN",
        username: "truenas_admin",
        api_key: "1-abc",
      },
    ]);
    expect(rpc[2]!.params).toEqual(["talon", { redeploy: false }]);
    expect(h.beforeRestart).toHaveBeenCalledOnce();
    expect(h.said[0]).toMatch(/v5\.41\.2 → v5\.42\.0/);
  });

  it("falls back to the older API-key login on TrueNAS 24.10", async () => {
    answer = (call) =>
      call.method === "auth.login_ex"
        ? { error: { code: -32601, message: "Method not found" } }
        : call.method === "auth.login_with_api_key"
          ? { result: true }
          : okTrueNas(call);
    await updateToLatest({ update: { truenas: TRUENAS } }, false, hooks());
    expect(rpc.map((c) => c.method).slice(0, 2)).toEqual([
      "auth.login_ex",
      "auth.login_with_api_key",
    ]);
  });

  it("stops before redeploying when the pull fails", async () => {
    answer = (call) =>
      call.method === "core.get_jobs"
        ? { result: [{ id: 41, state: "FAILED", error: "manifest unknown" }] }
        : okTrueNas(call);
    const h = hooks();
    await expect(
      updateToLatest({ update: { truenas: TRUENAS } }, false, h),
    ).rejects.toThrow(/manifest unknown/);
    expect(rpc.some((c) => c.method === "app.redeploy")).toBe(false);
    expect(h.beforeRestart).not.toHaveBeenCalled();
  });

  it("names a missing app", async () => {
    answer = (call) =>
      call.method === "app.query" ? { result: [] } : okTrueNas(call);
    await expect(
      updateToLatest({ update: { truenas: TRUENAS } }, false, hooks()),
    ).rejects.toThrow(/no app called "talon"/);
  });

  it("does nothing on the latest release unless forced", async () => {
    latestRelease.mockResolvedValue("5.41.2");
    const h = hooks();
    expect(
      await updateToLatest({ update: { truenas: TRUENAS } }, false, h),
    ).toBe("none");
    expect(h.said).toEqual(["✅ Already on the latest release (v5.41.2)."]);
    expect(rpc).toEqual([]);
  });

  it("swaps a Docker container through the socket", async () => {
    hasSocket.mockReturnValue(true);
    expect(await updateToLatest({}, true, hooks())).toBe("handoff");
    expect(dockerUpdate).toHaveBeenCalledWith(
      "5.42.0",
      true,
      expect.anything(),
      expect.any(Array),
    );
  });

  it("explains the ways in for a container it can't update", async () => {
    const h = hooks();
    expect(await updateToLatest({}, false, h)).toBe("none");
    expect(h.said[0]).toMatch(/TALON_TRUENAS_API_KEY/);
    expect(h.said[0]).toMatch(/docker\.sock/);
  });
});
