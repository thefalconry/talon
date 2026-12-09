import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchLatest = vi.fn();
vi.mock("baileys", () => ({ fetchLatestBaileysVersion: () => fetchLatest() }));
vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

const { resolveWaVersion, resetWaVersionCache } =
  await import("../frontend/whatsapp/connection/wa-version.js");

describe("resolveWaVersion", () => {
  beforeEach(() => {
    fetchLatest.mockReset();
    resetWaVersionCache();
  });

  it("returns the version WhatsApp currently serves", async () => {
    fetchLatest.mockResolvedValue({ version: [2, 3000, 123], isLatest: true });
    expect(await resolveWaVersion()).toEqual([2, 3000, 123]);
  });

  it("caches a successful lookup", async () => {
    fetchLatest.mockResolvedValue({ version: [2, 3000, 1], isLatest: true });
    await resolveWaVersion();
    await resolveWaVersion();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
  });

  it("falls back to undefined (Baileys' built-in version) when the lookup fails", async () => {
    fetchLatest.mockRejectedValue(new Error("offline"));
    expect(await resolveWaVersion()).toBeUndefined();
  });
});
