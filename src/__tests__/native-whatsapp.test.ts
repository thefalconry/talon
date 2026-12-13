/**
 * WhatsApp pairing over the native bridge — one attempt at a time, shown
 * again to a second client, ended by the scan, a timeout or a cancel.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerPairingProvider,
  type PairingAttempt,
  type PairingOutcome,
} from "../core/frontend-runtime/pairing-broker.js";
import {
  beginWhatsAppPairing,
  cancelWhatsAppPairing,
  finishWhatsAppPairing,
  whatsAppStatus,
} from "../frontend/native/surface/whatsapp.js";

let linked: boolean;
let settle: (outcome: PairingOutcome) => void;
let attempt: PairingAttempt;
const begin = vi.fn();

function freshAttempt(extra: Partial<PairingAttempt> = {}): PairingAttempt {
  const result = new Promise<PairingOutcome>((r) => (settle = r));
  attempt = {
    qrPng: new Uint8Array([137, 80, 78, 71]),
    result,
    cancel: vi.fn(() => settle({ ok: false, reason: "cancelled" })),
    ...extra,
  };
  return attempt;
}

beforeEach(() => {
  linked = false;
  begin.mockReset();
  begin.mockImplementation(async () => freshAttempt());
  registerPairingProvider({ label: "WhatsApp", isLinked: () => linked, begin });
});

afterEach(() => {
  cancelWhatsAppPairing();
  registerPairingProvider(null);
  vi.useRealTimers();
});

describe("native WhatsApp pairing", () => {
  it("reports when WhatsApp isn't running here", async () => {
    registerPairingProvider(null);
    expect(whatsAppStatus()).toEqual({
      available: false,
      linked: false,
      pending: false,
    });
    expect(await beginWhatsAppPairing()).toMatchObject({
      ok: false,
      error: /isn't enabled/,
    });
  });

  it("refuses to pair a linked account", async () => {
    linked = true;
    expect(await beginWhatsAppPairing()).toMatchObject({
      ok: false,
      error: /already linked/,
    });
    expect(begin).not.toHaveBeenCalled();
  });

  it("shows the QR, and the same one to a second client", async () => {
    const first = await beginWhatsAppPairing();
    expect(first).toEqual({
      ok: true,
      qrPng: Buffer.from([137, 80, 78, 71]).toString("base64"),
    });
    expect(whatsAppStatus().pending).toBe(true);
    expect(await beginWhatsAppPairing()).toEqual(first);
    expect(begin).toHaveBeenCalledOnce();
  });

  it("passes on the phone-number code", async () => {
    begin.mockImplementation(async () => freshAttempt({ code: "ABCD-1234" }));
    expect(await beginWhatsAppPairing()).toMatchObject({
      ok: true,
      code: "ABCD-1234",
    });
  });

  it("finishes with the linked identity", async () => {
    await beginWhatsAppPairing();
    const done = finishWhatsAppPairing();
    settle({ ok: true, identity: "+44 7700 900000" });
    expect(await done).toEqual({ ok: true, identity: "+44 7700 900000" });
    expect(whatsAppStatus().pending).toBe(false);
  });

  it("reports an expired window", async () => {
    await beginWhatsAppPairing();
    const done = finishWhatsAppPairing();
    settle({ ok: false, reason: "expired" });
    expect(await done).toEqual({ ok: false, reason: "expired" });
  });

  it("answers pending while the phone hasn't scanned yet", async () => {
    vi.useFakeTimers();
    await beginWhatsAppPairing();
    const done = finishWhatsAppPairing();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await done).toEqual({ ok: false, reason: "pending" });
    expect(whatsAppStatus().pending).toBe(true);
  });

  it("cancels the running attempt", async () => {
    await beginWhatsAppPairing();
    expect(cancelWhatsAppPairing()).toEqual({ ok: true });
    expect(attempt.cancel).toHaveBeenCalled();
    expect(await finishWhatsAppPairing()).toMatchObject({
      ok: false,
      reason: "none",
    });
  });

  it("says when a start fails", async () => {
    begin.mockRejectedValue(new Error("pairing already in progress"));
    expect(await beginWhatsAppPairing()).toMatchObject({
      ok: false,
      error: "Couldn't start pairing: pairing already in progress",
    });
  });
});
