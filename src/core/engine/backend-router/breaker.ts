/**
 * Backend circuit breaker — "is this backend actually working right now?"
 *
 * Headroom answers "how much plan is left". It says nothing about whether
 * runs on the backend succeed. In Sep 2026 Codex's login expired and its
 * default model was retired, so every run on it failed. Codex still had no
 * usage signal and read as 100% headroom, and the router kept sending
 * background work there for 36 hours. This module holds the missing
 * signal, fed by the outcome of every routed run:
 *
 *   - an auth failure (401, expired login, "run `… login`") opens the
 *     breaker at once: the next run is not going to fix a credential;
 *   - {@link BREAKER_FAILURE_THRESHOLD} consecutive failures of any other
 *     kind open it too;
 *   - a success closes it and clears the count.
 *
 * An open breaker reads as zero headroom (see `headroom.ts`) until its
 * cool-off ends. After that the backend is half-open: it can win again,
 * and one more failure without a success in between re-opens it straight
 * away with twice the cool-off, capped at {@link BREAKER_MAX_COOLOFF_MS}.
 *
 * A breaker opened by a plan/usage limit ("You've hit your weekly limit")
 * is different: the provider says when it lifts, and the operator can lift
 * it early (a paid usage reset). Its cool-off ends at the stated reset
 * time when that comes first, and a fresh plan-usage reading that shows
 * the limiting window below 100% closes it at once
 * ({@link closeLimitBreakerOnHeadroom}, called by `headroom.ts`). In Dec
 * 2026 a weekly-limit breaker on `claude` stayed open for two hours after
 * a usage reset while the usage API already read 0% used.
 *
 * An operator can also close a breaker by hand ({@link resetBackendBreaker}:
 * `talon backends reset <id>`, or `force: true` on spawn_agent).
 *
 * State lives in memory only. A restart gives every backend a fresh
 * chance, which is what an operator who just ran `codex login` and
 * restarted expects.
 */

import { log, logWarn } from "../../../util/log.js";
import { isUsageLimitMessage } from "../../errors.js";
import { parseSessionLimitResetMs } from "../../background/failure-backoff.js";

/** Consecutive non-auth failures that open the breaker. */
export const BREAKER_FAILURE_THRESHOLD = 3;
/** First cool-off. Each re-trip without a success in between doubles it. */
export const BREAKER_BASE_COOLOFF_MS = 15 * 60_000;
/** Ceiling on the cool-off. */
export const BREAKER_MAX_COOLOFF_MS = 4 * 60 * 60_000;

interface BreakerState {
  /** Failures since the last success. */
  consecutive: number;
  /** Times the breaker has opened since the last success. */
  trips: number;
  /** Epoch ms the current cool-off ends; undefined when never opened. */
  openUntil?: number;
  /** Why it last opened. */
  reason?: string;
  /** True when it last opened on a plan/usage limit, not a fault. */
  limit?: boolean;
  /** Epoch ms it last opened. */
  openedAt?: number;
}

/** An open breaker, as `headroom.ts` and the router log see it. */
export interface OpenBreaker {
  readonly reason: string;
  /** Epoch ms the cool-off ends. */
  readonly until: number;
  /**
   * True when a plan/usage limit opened it: a usage reading with headroom
   * again closes it early (see {@link closeLimitBreakerOnHeadroom}).
   */
  readonly limit: boolean;
}

const breakers = new Map<string, BreakerState>();

/**
 * Credential failures, not model or transport ones. Covers what the
 * backends actually say: HTTP 401, Codex's "refresh token" / "login
 * expired" wording, agy's "authentication required", and any "run
 * `x login`" remedy.
 */
const AUTH_FAILURE_RE =
  /\b401\b|unauthori[sz]ed|authentication (?:required|failed)|not (?:logged|signed) in|log(?:in|ged in) (?:has )?expired|refresh[_ ]token|invalid[_ ](?:api[_ ])?key|run [`'"]?[\w-]+ login/i;

/** Whether an error message describes a credential problem. */
export function isAuthFailureMessage(message: string): boolean {
  return AUTH_FAILURE_RE.test(message);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A run the caller cancelled says nothing about the backend. A timeout
 * does count: a backend that hangs is as unusable as one that errors.
 */
function isCallerAbort(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return true;
  return /aborted before the run started/i.test(messageOf(err));
}

function stateFor(id: string): BreakerState {
  let state = breakers.get(id);
  if (!state) {
    state = { consecutive: 0, trips: 0 };
    breakers.set(id, state);
  }
  return state;
}

/**
 * Slack past a limit's stated reset time before the breaker half-opens
 * (clock skew between us and the provider).
 */
const LIMIT_RESET_SLACK_MS = 60_000;

function open(id: string, state: BreakerState, reason: string, now: number) {
  state.trips += 1;
  let cooloff = Math.min(
    BREAKER_BASE_COOLOFF_MS * 2 ** (state.trips - 1),
    BREAKER_MAX_COOLOFF_MS,
  );
  state.limit = isUsageLimitMessage(reason);
  if (state.limit) {
    // The provider said when the limit lifts: no point waiting past it.
    const reset = parseSessionLimitResetMs(reason, now);
    if (reset !== null) {
      cooloff = Math.max(
        60_000,
        Math.min(cooloff, reset + LIMIT_RESET_SLACK_MS - now),
      );
    }
  }
  state.openedAt = now;
  state.openUntil = now + cooloff;
  state.reason = reason;
  logWarn(
    "router",
    `breaker open for ${id} (${reason}) — no routed work for ` +
      `${Math.round(cooloff / 60_000)}m`,
  );
}

/** Record a failed run on a backend. */
export function recordBackendRunFailure(
  id: string,
  err: unknown,
  now = Date.now(),
): void {
  if (isCallerAbort(err)) return;
  const state = stateFor(id);
  state.consecutive += 1;
  const message = messageOf(err).split("\n")[0]?.trim().slice(0, 160) ?? "";
  // Already open: a failure in the cool-off (a pinned run, say) must not
  // stretch it.
  if (state.openUntil !== undefined && now < state.openUntil) return;
  if (isAuthFailureMessage(message)) {
    open(id, state, `auth failure: ${message}`, now);
    return;
  }
  // Half-open (tripped before, no success since): the probe failed, so
  // re-open at once rather than waiting for a fresh run of failures.
  if (state.trips > 0) {
    open(id, state, `still failing after cool-off: ${message}`, now);
    return;
  }
  if (state.consecutive >= BREAKER_FAILURE_THRESHOLD) {
    open(
      id,
      state,
      `${state.consecutive} consecutive failures: ${message}`,
      now,
    );
  }
}

/** Record a successful run: the backend works, forget its failures. */
export function recordBackendRunSuccess(id: string): void {
  breakers.delete(id);
}

/** The breaker, when it is open at `now`; undefined when the backend may run. */
export function openBreaker(
  id: string,
  now = Date.now(),
): OpenBreaker | undefined {
  const state = breakers.get(id);
  if (!state?.openUntil || now >= state.openUntil) return undefined;
  return {
    reason: state.reason ?? "failing",
    until: state.openUntil,
    limit: state.limit === true,
  };
}

/**
 * Close a breaker that a plan/usage limit opened, given a usage reading for
 * the backend: `percent` is its limiting window (0-100), `readAt` the epoch
 * ms the provider was asked. A reading taken after the breaker opened that
 * is below 100% means the limit has lifted (the window reset, or the
 * operator bought a usage reset), so the backend gets its chance now rather
 * than at the end of the cool-off. A reading from before the trip proves
 * nothing and is ignored. A breaker opened by a fault (auth, repeated
 * errors) is left alone: plan headroom says nothing about those.
 *
 * Covers the half-open state too, so the next probe after the limit lifts
 * starts from a clean count. Returns whether it closed one.
 */
export function closeLimitBreakerOnHeadroom(
  id: string,
  percent: number,
  readAt: number,
): boolean {
  const state = breakers.get(id);
  if (!state?.limit || !Number.isFinite(percent) || percent >= 100) {
    return false;
  }
  if (state.openedAt !== undefined && readAt <= state.openedAt) return false;
  breakers.delete(id);
  log(
    "router",
    `breaker closed for ${id}: plan usage shows headroom again ` +
      `(${Math.round(percent)}% used)`,
  );
  return true;
}

/**
 * Close a backend's breaker by hand (`talon backends reset`, or a forced
 * spawn). Clears the trip history too, so the next failure starts the count
 * from scratch. Returns the breaker that was open, if any.
 */
export function resetBackendBreaker(
  id: string,
  why: string,
  now = Date.now(),
): OpenBreaker | undefined {
  const wasOpen = openBreaker(id, now);
  if (!breakers.delete(id)) return undefined;
  if (wasOpen) log("router", `breaker reset for ${id} (${why})`);
  return wasOpen;
}

/** Every backend whose breaker is open at `now`, for status output. */
export function listOpenBreakers(
  now = Date.now(),
): Array<OpenBreaker & { readonly id: string }> {
  const out: Array<OpenBreaker & { readonly id: string }> = [];
  for (const id of breakers.keys()) {
    const open = openBreaker(id, now);
    if (open) out.push({ id, ...open });
  }
  return out;
}

/** Test seam — close every breaker. */
export function resetBackendBreakersForTest(): void {
  breakers.clear();
}
