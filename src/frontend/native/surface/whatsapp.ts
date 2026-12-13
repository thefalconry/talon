/**
 * WhatsApp pairing from a native client — the same one-bounded-attempt
 * broker Telegram's /whatsapp drives (core/frontend-runtime/pairing-broker),
 * over the bridge. A client starts an attempt, shows the QR (and the
 * phone-number code, when there is one), then waits on `finish` for the
 * scan. Nothing retries on its own: a new attempt is always a human's tap.
 */

import {
  getPairingProvider,
  type PairingAttempt,
} from "../../../core/frontend-runtime/pairing-broker.js";
import { log } from "../../../util/log.js";
import type {
  WhatsAppPairFinishWire,
  WhatsAppPairStartWire,
  WhatsAppStatusWire,
} from "../protocol.js";

/** How long `finish` waits for the scan before answering "pending". */
const FINISH_WAIT_MS = 120_000;

type Running = {
  attempt: PairingAttempt;
  shown: WhatsAppPairStartWire;
  settled: boolean;
};

let running: Running | null = null;

export function whatsAppStatus(): WhatsAppStatusWire {
  const provider = getPairingProvider();
  return {
    available: provider !== null,
    linked: provider?.isLinked() ?? false,
    pending: running !== null && !running.settled,
  };
}

/** Start an attempt, or show the one already waiting for the phone. */
export async function beginWhatsAppPairing(): Promise<WhatsAppPairStartWire> {
  const provider = getPairingProvider();
  if (!provider)
    return { ok: false, error: "WhatsApp isn't enabled on this daemon" };
  if (provider.isLinked())
    return {
      ok: false,
      error:
        "WhatsApp is already linked. Unlink it on the phone first to pair again.",
    };
  if (running && !running.settled) return running.shown;
  let attempt: PairingAttempt;
  try {
    attempt = await provider.begin();
  } catch (err) {
    return {
      ok: false,
      error: `Couldn't start pairing: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!attempt.qrPng && !attempt.code) {
    attempt.cancel();
    return {
      ok: false,
      error:
        "No QR came back — WhatsApp may still be rate-limiting. Try later.",
    };
  }
  const entry: Running = {
    attempt,
    shown: {
      ok: true,
      ...(attempt.qrPng
        ? { qrPng: Buffer.from(attempt.qrPng).toString("base64") }
        : {}),
      ...(attempt.code ? { code: attempt.code } : {}),
    },
    settled: false,
  };
  running = entry;
  void attempt.result.then((outcome) => {
    entry.settled = true;
    if (outcome.ok)
      log("native", `WhatsApp paired from a client (${outcome.identity})`);
  });
  return entry.shown;
}

/** Wait for the running attempt to end and say how it went. */
export async function finishWhatsAppPairing(): Promise<WhatsAppPairFinishWire> {
  const entry = running;
  if (!entry)
    return { ok: false, reason: "none", error: "No pairing is running" };
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), FINISH_WAIT_MS);
  });
  const outcome = await Promise.race([entry.attempt.result, waited]);
  clearTimeout(timer);
  if (outcome === "pending") return { ok: false, reason: "pending" };
  if (running === entry) running = null;
  if (outcome.ok) return { ok: true, identity: outcome.identity };
  return {
    ok: false,
    reason: outcome.reason,
    ...(outcome.detail ? { error: outcome.detail } : {}),
  };
}

export function cancelWhatsAppPairing(): { ok: boolean } {
  const entry = running;
  running = null;
  if (!entry || entry.settled) return { ok: false };
  entry.attempt.cancel();
  return { ok: true };
}
