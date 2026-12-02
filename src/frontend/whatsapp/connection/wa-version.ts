/**
 * The WhatsApp Web version Baileys announces when it connects.
 *
 * Baileys ships with a version baked in at release time. WhatsApp retires
 * old web versions, and when it does every connect and every pairing
 * attempt closes with 405 "Connection Failure" until the library is
 * updated: the bot stays down and cannot even be re-paired. Asking for
 * the current version at connect time (Baileys' own
 * fetchLatestBaileysVersion) keeps the socket working across those bumps.
 *
 * Best effort: if the lookup fails or times out we return undefined and
 * Baileys falls back to its built-in version, i.e. the old behaviour.
 * Shared by the frontend socket (connection.ts) and the manual pairing
 * socket (pairing-service.ts).
 */

import * as baileys from "baileys";
import { log, logWarn } from "../../../util/log.js";

export type WaVersion = [number, number, number];

const CACHE_MS = 6 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 10_000;

let cached: { version: WaVersion; at: number } | undefined;

export async function resolveWaVersion(): Promise<WaVersion | undefined> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.version;
  try {
    const fetchLatest = baileys.fetchLatestBaileysVersion;
    const result = await Promise.race([
      fetchLatest(),
      new Promise<never>((_, reject) => {
        const t = setTimeout(
          () => reject(new Error("timed out")),
          LOOKUP_TIMEOUT_MS,
        );
        t.unref?.();
      }),
    ]);
    const version = result.version as WaVersion;
    if (!cached || cached.version.join(".") !== version.join(".")) {
      log("whatsapp", `using WhatsApp Web version ${version.join(".")}`);
    }
    cached = { version, at: Date.now() };
    return version;
  } catch (err) {
    logWarn(
      "whatsapp",
      `WhatsApp Web version lookup failed, using Baileys' built-in one: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return cached?.version;
  }
}

/** Test hook: forget the cached version. */
export function resetWaVersionCache(): void {
  cached = undefined;
}

/** Socket options with the current WhatsApp Web version added when known. */
export async function withWaVersion<T extends object>(
  opts: T,
): Promise<T & { version?: WaVersion }> {
  const version = await resolveWaVersion();
  return version ? { ...opts, version } : opts;
}
