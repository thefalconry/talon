import { beforeEach, describe, expect, it, vi } from "vitest";

const flows = new Map<string, unknown>();
const startLogin = vi.fn();

vi.mock("../core/auth/login-flow.js", () => ({
  activeLoginFlow: (p: string) => flows.get(p),
  startLogin: (...args: unknown[]) => startLogin(...args),
}));

vi.mock("../core/auth/status.js", () => ({
  isKnownAuthProvider: (p: string) => p === "claude" || p === "codex",
  providerLabel: (p: string) => (p === "claude" ? "Claude" : "Codex"),
  describeProviderStatus: (s: { loggedIn: boolean }) =>
    s.loggedIn ? "signed in" : "not signed in",
  readAllProviderStatus: async () => [
    {
      provider: "claude",
      loggedIn: true,
      expired: false,
      account: "max plan",
      loginExpiresAt: 1234,
    },
    { provider: "codex", loggedIn: false, expired: true },
  ],
}));

import {
  beginLogin,
  cancelLogin,
  finishLogin,
  listLogins,
} from "../frontend/native/surface/logins.js";
import type { TalonConfig } from "../core/config/index.js";

function fakeFlow(outcome: unknown = { ok: true }) {
  return {
    prompt: Promise.resolve({
      url: "https://claude.ai/oauth/authorize?x",
      needsCode: true,
    }),
    done: Promise.resolve(outcome),
    submitCode: vi.fn(),
    cancel: vi.fn(),
  };
}

const config = { claudeBinary: "/opt/claude" } as TalonConfig;

beforeEach(() => {
  flows.clear();
  startLogin.mockReset();
});

describe("native logins", () => {
  it("lists every login with its state and any running sign-in", async () => {
    flows.set("codex", fakeFlow());
    expect(await listLogins()).toEqual([
      {
        provider: "claude",
        label: "Claude",
        loggedIn: true,
        expired: false,
        account: "max plan",
        expiresAt: 1234,
        summary: "signed in",
        pending: false,
      },
      {
        provider: "codex",
        label: "Codex",
        loggedIn: false,
        expired: true,
        summary: "not signed in",
        pending: true,
      },
    ]);
  });

  it("starts a sign-in with the configured CLI and returns its page", async () => {
    startLogin.mockReturnValue(fakeFlow());
    expect(await beginLogin(config, "claude")).toEqual({
      ok: true,
      url: "https://claude.ai/oauth/authorize?x",
      needsCode: true,
    });
    expect(startLogin).toHaveBeenCalledWith("claude", {
      claude: "/opt/claude",
      codex: undefined,
    });
  });

  it("picks up a sign-in that is already running", async () => {
    flows.set("claude", fakeFlow());
    expect((await beginLogin(config, "claude")).ok).toBe(true);
    expect(startLogin).not.toHaveBeenCalled();
  });

  it("refuses a login it doesn't know", async () => {
    expect(await beginLogin(config, "gemini")).toEqual({
      ok: false,
      error: 'No login called "gemini"',
    });
    expect(startLogin).not.toHaveBeenCalled();
  });

  it("says why the CLI couldn't start", async () => {
    startLogin.mockReturnValue({
      ...fakeFlow(),
      prompt: Promise.reject(new Error("spawn claude ENOENT")),
    });
    expect(await beginLogin(config, "claude")).toEqual({
      ok: false,
      error: "spawn claude ENOENT",
    });
  });

  it("hands over the code and reports the sign-in done", async () => {
    const flow = fakeFlow();
    flows.set("claude", flow);
    expect(await finishLogin("claude", " abc#123 ")).toEqual({ ok: true });
    expect(flow.submitCode).toHaveBeenCalledWith(" abc#123 ");
  });

  it("reports a failed sign-in with the CLI's reason", async () => {
    const flow = fakeFlow({ ok: false, reason: "failed", detail: "bad code" });
    flows.set("claude", flow);
    expect(await finishLogin("claude", "nope")).toEqual({
      ok: false,
      reason: "failed",
      error: "bad code",
    });
  });

  it("waits without a code, for Codex", async () => {
    const flow = fakeFlow();
    flows.set("codex", flow);
    expect(await finishLogin("codex")).toEqual({ ok: true });
    expect(flow.submitCode).not.toHaveBeenCalled();
  });

  it("answers pending while the CLI is still going", async () => {
    vi.useFakeTimers();
    try {
      flows.set("claude", { ...fakeFlow(), done: new Promise(() => {}) });
      const finished = finishLogin("claude", "abc");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await finished).toEqual({ ok: false, reason: "pending" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes and cancels only a sign-in that is running", async () => {
    expect(await finishLogin("claude", "abc")).toMatchObject({
      ok: false,
      reason: "none",
    });
    expect(cancelLogin("claude")).toEqual({ ok: false });
    const flow = fakeFlow();
    flows.set("claude", flow);
    expect(cancelLogin("claude")).toEqual({ ok: true });
    expect(flow.cancel).toHaveBeenCalled();
  });
});
