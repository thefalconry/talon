import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BankedResetClaim,
  BankedResetOffer,
} from "../core/agent-runtime/capabilities.js";
import type { TalonConfig } from "../core/config/index.js";

const h = vi.hoisted(() => ({
  pooled: vi.fn(),
  acquire: vi.fn(),
  accounts: [] as { id: string }[],
  exposed: ["claude", "claude-2"],
}));
vi.mock("../core/engine/backend-controller/index.js", () => ({
  getPooledBackend: h.pooled,
  acquireBackendInstance: h.acquire,
  listAvailableBackends: () => h.exposed.map((id) => ({ id, label: id })),
}));
vi.mock("../core/config/claude-accounts.js", () => ({
  listClaudeAccounts: () => h.accounts,
}));

const { decideReset, requestIdFor, resetRedeemerForTest, runResetRedeemer } =
  await import("../core/background/pulse/reset-redeemer.js");
const { pickGrant } =
  await import("../backend/claude-sdk/usage/banked-reset.js");

const NOW = Date.parse("2026-12-25T00:00:00Z");
const CONFIG = {} as TalonConfig;
const HOUR = 3_600_000;

function offer(
  hoursLeft: number | undefined,
  grant: Partial<BankedResetOffer["grant"]> = {},
  rest: Partial<BankedResetOffer> = {},
): BankedResetOffer {
  return {
    grant: {
      id: "holiday",
      label: "Holiday reset",
      resetsLeft: 1,
      ...(hoursLeft === undefined
        ? {}
        : { endsAt: new Date(NOW + hoursLeft * HOUR).toISOString() }),
      clears: ["five_hour", "seven_day"],
      percentUsed: { five_hour: 10, seven_day: 60 },
      useRequiresLimit: false,
      ...grant,
    },
    atLimit: false,
    totalResetsLeft: 1,
    ...rest,
  };
}

describe("decideReset", () => {
  it("leaves a reset alone until its last day", () => {
    expect(decideReset(offer(48), NOW)).toBe("none");
    expect(decideReset(offer(undefined), NOW)).toBe("none");
    expect(decideReset(offer(-1), NOW)).toBe("none");
  });

  it("warns first, then spends in the last two hours", () => {
    expect(decideReset(offer(20), NOW)).toBe("notice");
    expect(decideReset(offer(1.5), NOW)).toBe("spend");
  });

  it("spends a limit-only reset as soon as a limit is hit", () => {
    const limitOnly = { useRequiresLimit: true };
    expect(decideReset(offer(1, limitOnly), NOW)).toBe("notice");
    expect(decideReset(offer(20, limitOnly, { atLimit: true }), NOW)).toBe(
      "spend",
    );
  });

  it("holds back during a cooldown and when there is nothing to clear", () => {
    const cooldownUntil = new Date(NOW + HOUR / 2).toISOString();
    expect(decideReset(offer(1, {}, { cooldownUntil }), NOW)).toBe("notice");
    const percentUsed = { five_hour: 0, seven_day: 0 };
    expect(decideReset(offer(1, { percentUsed }), NOW)).toBe("notice");
  });
});

describe("runResetRedeemer", () => {
  let sent: string[];
  const notify = async (t: string) => void sent.push(t);
  const claim =
    vi.fn<(grantId: string, requestId: string) => Promise<BankedResetClaim>>();
  const getOffer = vi.fn();
  const backend = { usage: { bankedResets: { getOffer, claim } } };

  beforeEach(() => {
    sent = [];
    h.accounts = [];
    h.exposed = ["claude", "claude-2"];
    resetRedeemerForTest();
    for (const f of [claim, getOffer, h.pooled, h.acquire]) f.mockReset();
    h.pooled.mockReturnValue(backend);
    claim.mockResolvedValue({ result: "reset", cleared: ["seven_day"] });
  });
  afterEach(resetRedeemerForTest);

  it("announces an expiring reset once and doesn't spend it early", async () => {
    getOffer.mockResolvedValue(offer(20));
    await runResetRedeemer(CONFIG, NOW, notify);
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Holiday reset");
    expect(claim).not.toHaveBeenCalled();
  });

  it("spends it near the deadline, once, and says so", async () => {
    getOffer.mockResolvedValue(offer(1));
    await runResetRedeemer(CONFIG, NOW, notify);
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(getOffer).toHaveBeenCalledWith({ soonestExpiry: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("cleared: weekly");
  });

  it("retries an unconfirmed claim with the same request id", async () => {
    getOffer.mockResolvedValue(offer(1));
    claim.mockResolvedValueOnce({ result: "error", cleared: [] });
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(sent).toEqual([]);
    await runResetRedeemer(CONFIG, NOW, notify);
    const ids = claim.mock.calls.map((c) => c[1]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(sent).toHaveLength(1);
  });

  it("reports a refusal once and stops asking", async () => {
    getOffer.mockResolvedValue(offer(1));
    claim.mockResolvedValue({
      result: "ineligible",
      reason: "paused",
      cleared: [],
    });
    await runResetRedeemer(CONFIG, NOW, notify);
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("paused");
  });

  it("starts an idle account for the check and releases it", async () => {
    h.accounts = [{ id: "claude-2" }];
    const release = vi.fn(async () => {});
    h.pooled.mockImplementation((id: string) =>
      id === "claude" ? { usage: {} } : null,
    );
    h.acquire.mockResolvedValue({ backend, release });
    getOffer.mockResolvedValue(offer(1));
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(h.acquire).toHaveBeenCalledExactlyOnceWith("claude-2");
    expect(release).toHaveBeenCalledTimes(1);
    expect(sent[0]).toContain("claude-2");
  });

  it("doesn't start Claude where it isn't an exposed backend", async () => {
    h.exposed = ["opencode"];
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(h.pooled).not.toHaveBeenCalled();
    expect(h.acquire).not.toHaveBeenCalled();
  });

  it("carries on to the next account when one fails", async () => {
    h.accounts = [{ id: "claude-2" }];
    getOffer
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(offer(1));
    await runResetRedeemer(CONFIG, NOW, notify);
    expect(claim).toHaveBeenCalledTimes(1);
  });
});

it("gives each reset of a grant its own request id", () => {
  const { grant } = offer(1, { resetsLeft: 2 });
  const id = requestIdFor("claude", grant);
  expect(id).toMatch(/^[a-f0-9]{32}$/);
  expect(requestIdFor("claude", { ...grant, resetsLeft: 1 })).not.toBe(id);
  expect(requestIdFor("claude-2", grant)).not.toBe(id);
});

it("pickGrant can prefer the soonest deadline over the server's choice", () => {
  const g = (id: string, hours: number) => ({
    ...offer(hours).grant,
    id,
    paused: false,
    usableNow: true,
  });
  const status = {
    atLimit: false,
    nextGrantId: "late",
    grants: [g("late", 50), g("soon", 1)],
  };
  expect(pickGrant(status, NOW)?.id).toBe("late");
  expect(pickGrant(status, NOW, true)?.id).toBe("soon");
});
