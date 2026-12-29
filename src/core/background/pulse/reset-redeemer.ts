/**
 * Spends a banked usage-limit reset that is about to expire.
 *
 * A banked reset is one-off, so Talon normally leaves it to the operator
 * (the confirm button behind /usage). Once its deadline is close that
 * caution protects nothing: unspent, it is simply lost. So, per account:
 *
 *   - within {@link NOTICE_MS} of the deadline the admin is told, once, and
 *     can still choose their own moment;
 *   - within {@link SPEND_MS} it is spent. A grant that only works at a limit
 *     is spent earlier, the first time in the notice period it can be.
 *
 * A grant without a deadline is never touched, nor is one that would clear
 * nothing (every window it covers is at 0%). `autoRedeemResets: false` turns
 * the whole thing off. Not reachable from any agent tool.
 */

import { createHash } from "node:crypto";
import type {
  BankedResetClaim,
  BankedResetControl,
  BankedResetGrant,
  BankedResetOffer,
} from "../../agent-runtime/capabilities.js";
import { resetWindowName } from "../../agent-runtime/reset-windows.js";
import { listClaudeAccounts } from "../../config/claude-accounts.js";
import type { TalonConfig } from "../../config/index.js";
import {
  acquireBackendInstance,
  getPooledBackend,
  listAvailableBackends,
} from "../../engine/backend-controller/index.js";
import { notifyAdmin } from "../../frontend-runtime/admin-notify.js";
import { log, logWarn } from "../../../util/log.js";
import { formatSmartTimestamp } from "../../../util/time.js";

/** Several passes fit in the spend window, so one failed call isn't fatal. */
const CHECK_INTERVAL_MS = 30 * 60_000;
const FIRST_CHECK_MS = 60_000;
const NOTICE_MS = 24 * 60 * 60_000;
const SPEND_MS = 2 * 60 * 60_000;

/** Answers that settle nothing; the next pass tries again. */
const RETRYABLE: ReadonlySet<BankedResetClaim["result"]> = new Set([
  "unavailable",
  "rate_limited",
  "error",
  "auth_error",
  "cooldown",
  "not_limited",
]);

export type ResetDecision = "none" | "notice" | "spend";

/** What to do about `offer` right now. */
export function decideReset(
  offer: BankedResetOffer,
  now = Date.now(),
): ResetDecision {
  const { grant } = offer;
  const left = (grant.endsAt ? Date.parse(grant.endsAt) : NaN) - now;
  if (!(left > 0 && left <= NOTICE_MS)) return "none";
  const cooldown = offer.cooldownUntil ? Date.parse(offer.cooldownUntil) : NaN;
  if (cooldown > now) return "notice";
  if (grant.useRequiresLimit) return offer.atLimit ? "spend" : "notice";
  if (left > SPEND_MS) return "notice";
  const used = Object.values(grant.percentUsed);
  return used.length > 0 && used.every((p) => p === 0) ? "notice" : "spend";
}

/**
 * The idempotency key for spending this grant's current reset. Derived, not
 * random: a retry after a lost answer or a restart sends the same key, so it
 * can't spend a second reset. The count makes the grant's next reset a new
 * request.
 */
export function requestIdFor(backendId: string, grant: BankedResetGrant) {
  return createHash("sha256")
    .update(`auto-redeem:${backendId}:${grant.id}:${grant.resetsLeft}`)
    .digest("hex")
    .slice(0, 32);
}

const windows = (keys: string[]): string =>
  keys.map(resetWindowName).join(", ");

function noticeText(backendId: string, offer: BankedResetOffer): string {
  const { grant } = offer;
  const by = formatSmartTimestamp(Date.parse(grant.endsAt ?? ""));
  const plan = grant.useRequiresLimit
    ? "It only works while you're at a limit; I'll use it if you reach one before then."
    : "I'll use it shortly before then unless you use it first from /usage.";
  return `⏳ A usage-limit reset on ${backendId} (${grant.label}) expires ${by}. ${plan}`;
}

function spentText(
  backendId: string,
  grant: BankedResetGrant,
  claim: BankedResetClaim,
): string {
  const cleared = windows(
    claim.cleared.length > 0 ? claim.cleared : grant.clears,
  );
  return (
    `✅ Used the ${backendId} usage-limit reset (${grant.label}) before it expired` +
    (cleared ? ` — cleared: ${cleared}.` : ".")
  );
}

/** Backend+grant pairs the admin has already been told about / given up on. */
const announced = new Set<string>();
const settled = new Set<string>();

async function handleAccount(
  backendId: string,
  control: BankedResetControl,
  now: number,
  notify: (text: string) => Promise<unknown>,
): Promise<void> {
  const offer = await control.getOffer({ soonestExpiry: true });
  if (!offer) return;
  const { grant } = offer;
  const decision = decideReset(offer, now);
  if (decision === "none") return;

  if (decision === "notice") {
    const key = `${backendId}:${grant.id}`;
    if (announced.has(key)) return;
    announced.add(key);
    await notify(noticeText(backendId, offer));
    return;
  }

  const requestId = requestIdFor(backendId, grant);
  if (settled.has(requestId)) return;
  const claim = await control.claim(grant.id, requestId);
  log("bot", `Auto-redeem on ${backendId} (${grant.id}): ${claim.result}`);
  if (RETRYABLE.has(claim.result)) return;
  settled.add(requestId);
  if (claim.result === "reset")
    await notify(spentText(backendId, grant, claim));
  else if (claim.result === "ineligible")
    await notify(
      `⚠️ The ${backendId} usage-limit reset (${grant.label}) is about to expire, but Claude refused it${claim.reason ? ` (${claim.reason})` : ""}.`,
    );
}

/** One pass over every exposed Claude account. Exported for tests. */
export async function runResetRedeemer(
  config: TalonConfig,
  now = Date.now(),
  notify: (text: string) => Promise<unknown> = notifyAdmin,
): Promise<void> {
  const exposed = new Set(listAvailableBackends(config).map((b) => b.id));
  const accounts = ["claude", ...listClaudeAccounts().map((a) => a.id)];
  for (const id of accounts.filter((a) => exposed.has(a))) {
    let release: (() => Promise<void>) | undefined;
    try {
      // An idle account's reset expires all the same, so one that isn't
      // running is started for the read and released again.
      let backend = getPooledBackend(id);
      if (!backend) {
        const acquired = await acquireBackendInstance(id);
        release = acquired.release;
        backend = acquired.backend;
      }
      const control = backend.usage?.bankedResets;
      if (control) await handleAccount(id, control, now, notify);
    } catch (err) {
      logWarn(
        "bot",
        `Auto-redeem check failed on ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await release?.().catch(() => undefined);
    }
  }
}

let stop: (() => void) | undefined;

export function startResetRedeemer(config: TalonConfig): void {
  stopResetRedeemer();
  if (!config.autoRedeemResets) return;
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    void runResetRedeemer(config).finally(() => {
      running = false;
    });
  };
  const first = setTimeout(tick, FIRST_CHECK_MS);
  const interval = setInterval(tick, CHECK_INTERVAL_MS);
  first.unref();
  interval.unref();
  stop = () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}

export function stopResetRedeemer(): void {
  stop?.();
  stop = undefined;
}

export function resetRedeemerForTest(): void {
  stopResetRedeemer();
  announced.clear();
  settled.clear();
}
