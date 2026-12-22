/**
 * Headroom — "how much of this backend is left?", answered the same way for
 * every backend regardless of what it can tell us about itself.
 *
 * Two sources, in precedence order:
 *
 *   - `plan`   — the backend's own subscription windows
 *                (`UsageTelemetry.getPlanUsage`). Authoritative: it is the
 *                provider's own count, including spend from outside Talon.
 *   - `ledger` — Talon's local rolling token count (see `ledger.ts`) against
 *                the operator's soft budget (`config.backendBudgets`). The
 *                fallback for backends with no account API.
 *
 * A backend with neither reports `source: "none"` and headroom 0: nothing
 * is known about it, so it is never *preferred*. It still clears the
 * ceiling (there is no window to be over), so it runs work when nothing
 * measured is available. It used to read as 1. That made a Codex install
 * with an expired login, and so no usage signal, the router's favourite
 * for 36 hours while every run on it failed.
 *
 * On top of either source sit two "this backend is not working" signals.
 * Either one zeroes the headroom and pins the limiting window at 100%, so
 * the ceiling drops the backend whenever anything else is left:
 *
 *   - the backend's own telemetry reports a rejected credential
 *     (`UsageTelemetry.getAuthFailure`, e.g. the Codex usage endpoint's 401)
 *     or no credential at all (`UsageTelemetry.getMissingCredentials`, a
 *     backend that was never signed in);
 *   - the run breaker is open (`breaker.ts`): an auth failure or repeated
 *     failures on runs routed there.
 *
 * Reads are cached for 60s per backend: `/usage`, the router and the
 * `plan_usage` tool all ask, and a plan lookup can be a subprocess spawn. A
 * failed refresh keeps the last good value and flags it `stale` rather than
 * pretending the backend emptied.
 *
 * A kept value can outlive its own windows. A backend's telemetry serves
 * its last good reading while its endpoint fails (claude-2's usage endpoint
 * answering 401 in Dec 2026), so at 21:50 the router still saw "5h 86%
 * used, resets 21:00" and refused spawns on it. A window whose `resetsAt`
 * has passed has rolled over: it is read as 0% used (`lapsed`), and the
 * reading is flagged `stale`, until a fresh one replaces it. This is applied
 * on every read, like the breaker, because it depends on the clock, not on
 * when the value was cached.
 */

import type { Backend, PlanUsage } from "../../agent-runtime/capabilities.js";
import type { TalonConfig } from "../../config/index.js";
import {
  acquireBackendInstance,
  getPooledBackend,
  listAvailableBackends,
} from "../backend-controller/index.js";
import { ledgerUsage } from "./ledger.js";
import { closeLimitBreakerOnHeadroom, openBreaker } from "./breaker.js";

/** How long a headroom reading is reused before the source is asked again. */
export const HEADROOM_CACHE_MS = 60_000;

/** Where a headroom figure came from. Also its ranking priority. */
type HeadroomSource = "plan" | "ledger" | "none";

/** The window that is closest to its limit — what the ceiling is judged on. */
export interface LimitingWindow {
  readonly label: string;
  /** 0-100. */
  readonly percent: number;
  readonly resetsAt?: string;
  /** The model or group the window limits, when not the whole account. */
  readonly scope?: string;
}

export interface BackendHeadroom {
  readonly id: string;
  readonly label: string;
  /** 0..1 — 1 is empty, 0 is at the limit. */
  readonly headroom: number;
  readonly limiting?: LimitingWindow;
  readonly source: HeadroomSource;
  /** Epoch ms of the underlying read. */
  readonly fetchedAt: number;
  /** True when the last refresh failed and this is the previous value. */
  readonly stale?: boolean;
  /**
   * The model the figure was judged for: the one a run routed here would
   * use. A window limiting other models does not count against it.
   */
  readonly model?: string;
  /**
   * The raw plan reading this came from, when `source` is `"plan"`. Carried
   * so `/usage` and the `plan_usage` tool render the real windows off the
   * same (cached) fetch the router ranked on, instead of asking twice.
   */
  readonly plan?: PlanUsage;
  /**
   * Why the backend is treated as unusable right now (a rejected login, an
   * open breaker). Set means headroom 0 and a 100% limiting window.
   */
  readonly unavailable?: string;
}

interface CacheEntry {
  value: BackendHeadroom;
  /** Epoch ms the value was computed (not the same as a stale `fetchedAt`). */
  cachedAt: number;
}

const cache = new Map<string, CacheEntry>();

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

/** headroom = 1 − (tightest window) / 100. */
function headroomFor(percent: number): number {
  return Math.max(0, Math.min(1, 1 - clampPercent(percent) / 100));
}

type Window = PlanUsage["windows"][number];

function words(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/**
 * Whether a model id belongs to a window's scope: every word of one of the
 * scope's model names appears in the id. "Fable" matches
 * `claude-fable-5-2`, "Gemini 4 Argon" matches `gemini-4-argon-high`,
 * "Claude Opus 5.5" matches `claude-opus-5-5`.
 */
export function modelInScope(model: string, window: Window): boolean {
  const id = new Set(words(model));
  const names = window.models?.length ? window.models : [window.scope ?? ""];
  return names.some((name) => {
    const need = words(name);
    return need.length > 0 && need.every((w) => id.has(w));
  });
}

function tightest(windows: readonly Window[]): Window | undefined {
  let worst: Window | undefined;
  for (const window of windows) {
    if (!worst || window.percent > worst.percent) worst = window;
  }
  return worst;
}

/** Scoped windows grouped by what they limit, in report order. */
function byScope(windows: readonly Window[]): Window[][] {
  const groups = new Map<string, Window[]>();
  for (const w of windows) {
    const key = w.scope as string;
    groups.set(key, [...(groups.get(key) ?? []), w]);
  }
  return [...groups.values()];
}

/**
 * The windows that limit a run, for the model it would use when known.
 *
 * Account-wide windows always count. A scoped window (one model's own cap,
 * a quota group) counts only for the models it covers: Fable's weekly cap
 * running out leaves Opus on the same account untouched. With no model to
 * go on, or one that no scope names, the backend is judged by its
 * account-wide windows, or, where every window is scoped (Antigravity's
 * quota groups), by the group with the most left: a run there can use it.
 */
function applicable(usage: PlanUsage, model?: string): Window[] {
  const account = usage.windows.filter((w) => !w.scope);
  const scoped = usage.windows.filter((w) => w.scope);
  if (model) {
    const mine = scoped.filter((w) => modelInScope(model, w));
    if (mine.length > 0) return [...account, ...mine];
  }
  if (account.length > 0 || scoped.length === 0) return account;
  let best: Window[] = [];
  let bestPercent = Infinity;
  for (const group of byScope(scoped)) {
    const percent = tightest(group)?.percent ?? 0;
    if (percent < bestPercent) {
      best = group;
      bestPercent = percent;
    }
  }
  return best;
}

/**
 * The tightest window that limits a run on `model` (see `applicable`).
 * `undefined` when the plan reports no windows, which is how a backend
 * that answers but has nothing to say is told apart from one that never
 * answered.
 */
export function limitingWindowOf(
  usage: PlanUsage | undefined,
  model?: string,
): LimitingWindow | undefined {
  if (!usage || usage.windows.length === 0) return undefined;
  const worst = tightest(applicable(usage, model));
  if (!worst) return undefined;
  return {
    label: worst.label,
    percent: clampPercent(worst.percent),
    ...(worst.resetsAt ? { resetsAt: worst.resetsAt } : {}),
    ...(worst.scope ? { scope: worst.scope } : {}),
  };
}

/** Headroom from a `PlanUsage`, or `undefined` when it carries no windows. */
export function headroomFromPlan(
  id: string,
  label: string,
  usage: PlanUsage | undefined,
  model?: string,
): BackendHeadroom | undefined {
  const limiting = limitingWindowOf(usage, model);
  if (!limiting || !usage) return undefined;
  return {
    id,
    label,
    headroom: headroomFor(limiting.percent),
    limiting,
    source: "plan",
    fetchedAt: usage.fetchedAt,
    plan: usage,
    ...(model ? { model } : {}),
  };
}

/** The soft budget an operator declared for a backend, if any. */
function budgetFor(
  config: TalonConfig | undefined,
  id: string,
): { tokensPer5h?: number; tokensPerDay?: number } | undefined {
  const budget = config?.backendBudgets?.[id];
  if (!budget) return undefined;
  if (budget.tokensPer5h === undefined && budget.tokensPerDay === undefined) {
    return undefined;
  }
  return budget;
}

/** Whether the operator gave this backend a local budget to measure against. */
export function hasBudget(
  config: TalonConfig | undefined,
  id: string,
): boolean {
  return budgetFor(config, id) !== undefined;
}

/**
 * Headroom from the local ledger. The tighter of the two configured windows
 * wins, so a backend that is fine on the day but has just burned its 5h
 * allowance still reads as full.
 */
export function headroomFromLedger(
  id: string,
  label: string,
  config: TalonConfig | undefined,
  now = Date.now(),
): BackendHeadroom | undefined {
  const budget = budgetFor(config, id);
  if (!budget) return undefined;
  const used = ledgerUsage(id, now);
  const windows: LimitingWindow[] = [];
  if (budget.tokensPer5h !== undefined) {
    windows.push({
      label: "5h (local budget)",
      percent: clampPercent((used.tokens5h / budget.tokensPer5h) * 100),
    });
  }
  if (budget.tokensPerDay !== undefined) {
    windows.push({
      label: "24h (local budget)",
      percent: clampPercent((used.tokensDay / budget.tokensPerDay) * 100),
    });
  }
  let worst = windows[0] as LimitingWindow;
  for (const window of windows)
    if (window.percent > worst.percent) worst = window;
  return {
    id,
    label,
    headroom: headroomFor(worst.percent),
    limiting: worst,
    source: "ledger",
    fetchedAt: now,
  };
}

/** The "nothing to measure" reading: headroom 0, but under any ceiling. */
function unknownHeadroom(
  id: string,
  label: string,
  now: number,
): BackendHeadroom {
  return { id, label, headroom: 0, source: "none", fetchedAt: now };
}

/** What a backend's telemetry said: its plan windows and any auth failure. */
interface PlanRead {
  usage?: PlanUsage;
  authFailure?: string;
  /** The model a run routed here would use. */
  model?: string;
}

/**
 * The model a routed run would use: the operator's `backendDefaults`, else
 * the backend's own default. Undefined when neither answers.
 */
async function defaultModelOf(
  backend: Pick<Backend, "models">,
  id: string,
  config: TalonConfig | undefined,
): Promise<string | undefined> {
  const configured = config?.backendDefaults?.[id];
  if (configured) return configured;
  try {
    return (await backend.models?.getDefaultModelId()) ?? undefined;
  } catch {
    return undefined;
  }
}

function authFailureOf(
  usage:
    | {
        getAuthFailure?(): string | undefined;
        getMissingCredentials?(): string | undefined;
      }
    | undefined,
): string | undefined {
  try {
    return (
      missingCredentialsOf(usage) ||
      usage?.getAuthFailure?.call(usage) ||
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Why a backend has no credential at all, per its own cheap check. Never
 * throws: a check that fails says nothing, and the backend stays usable.
 */
export function missingCredentialsOf(
  usage: { getMissingCredentials?(): string | undefined } | undefined,
): string | undefined {
  try {
    return usage?.getMissingCredentials?.call(usage) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ask a backend for its plan windows. Rejects like the backend does.
 *
 * A pooled instance is used as-is. An idle backend (no chat bound to it) is
 * booted transiently for the read and released again: its quota is just as
 * real when nothing is routed to it, and reporting "not running" there made
 * `/usage` hide exactly the headroom the router needs to pick a backend that
 * is *not* currently in use. The read is the backend's own cached one, so at
 * most one boot per cache window.
 */
async function readPlanUsage(
  id: string,
  config: TalonConfig | undefined,
): Promise<PlanRead> {
  const pooled = getPooledBackend(id);
  if (pooled) {
    const usage = pooled.usage?.getPlanUsage
      ? await pooled.usage.getPlanUsage.call(pooled.usage)
      : undefined; // pooled, but reports no plan windows
    // Read after the plan fetch: that fetch is what discovers a 401.
    const authFailure = authFailureOf(pooled.usage);
    const model = usage ? await defaultModelOf(pooled, id, config) : undefined;
    return {
      ...(usage ? { usage } : {}),
      ...(authFailure ? { authFailure } : {}),
      ...(model ? { model } : {}),
    };
  }
  let acquired;
  try {
    acquired = await acquireBackendInstance(id);
  } catch {
    return {}; // can't boot it (not configured, no auth) — stay quiet
  }
  try {
    const telemetry = acquired.backend.usage;
    const usage = telemetry?.getPlanUsage
      ? await telemetry.getPlanUsage.call(telemetry)
      : undefined;
    const authFailure = authFailureOf(telemetry);
    const model = usage
      ? await defaultModelOf(acquired.backend, id, config)
      : undefined;
    return {
      ...(usage ? { usage } : {}),
      ...(authFailure ? { authFailure } : {}),
      ...(model ? { model } : {}),
    };
  } finally {
    await acquired.release().catch(() => {});
  }
}

/**
 * Headroom for one backend, cached for {@link HEADROOM_CACHE_MS}.
 *
 * `force` skips the cache — the `plan_usage` tool asks for a fresh read
 * because the operator is looking at the number right now.
 */
export async function getBackendHeadroom(
  id: string,
  label: string,
  config: TalonConfig | undefined,
  options?: { force?: boolean; now?: number },
): Promise<BackendHeadroom> {
  const now = options?.now ?? Date.now();
  const cached = cache.get(id);
  if (!options?.force && cached && now - cached.cachedAt < HEADROOM_CACHE_MS) {
    return withBreaker(withLapsedWindows(cached.value, now), now);
  }

  let value: BackendHeadroom;
  try {
    const read = await readPlanUsage(id, config);
    const plan = headroomFromPlan(id, label, read.usage, read.model);
    value =
      plan ??
      headroomFromLedger(id, label, config, now) ??
      unknownHeadroom(id, label, now);
    if (read.authFailure) value = unavailable(value, read.authFailure);
    // A breaker a usage limit opened closes as soon as a reading taken
    // after the trip shows room again: the limit lifted early (a usage
    // reset) or on time, and waiting out the cool-off only idles the plan.
    else if (plan?.limiting) {
      closeLimitBreakerOnHeadroom(id, plan.limiting.percent, plan.fetchedAt);
    }
  } catch {
    // The source is unreachable this minute. Keeping the last good reading
    // is the conservative answer: forgetting it would read as "empty" and
    // send the next background run straight at a backend near its ceiling.
    value = cached
      ? { ...cached.value, stale: true }
      : unknownHeadroom(id, label, now);
  }
  cache.set(id, { value, cachedAt: now });
  return withBreaker(withLapsedWindows(value, now), now);
}

/** Whether a window's stated reset time has passed at `now`. */
function hasLapsed(window: Window, now: number): boolean {
  if (!window.resetsAt) return false;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) && at <= now;
}

/**
 * A plan reading with every window whose reset has passed read as 0% used
 * and marked `lapsed`; the reading itself when none has.
 */
export function lapsePlanWindows(usage: PlanUsage, now: number): PlanUsage {
  if (!usage.windows.some((w) => hasLapsed(w, now))) return usage;
  return {
    ...usage,
    windows: usage.windows.map((w) =>
      hasLapsed(w, now) ? { ...w, percent: 0, lapsed: true } : w,
    ),
  };
}

/**
 * Overlay the clock on a plan reading: windows that have reset since the
 * read count as empty, and the figure is flagged stale so renderers say it
 * is waiting on a fresh read. A reading already marked unavailable (a
 * rejected login) stays as it is.
 */
function withLapsedWindows(
  value: BackendHeadroom,
  now: number,
): BackendHeadroom {
  if (value.source !== "plan" || !value.plan || value.unavailable) {
    return value;
  }
  const plan = lapsePlanWindows(value.plan, now);
  if (plan === value.plan) return value;
  const fresh = headroomFromPlan(value.id, value.label, plan, value.model);
  return fresh ? { ...fresh, stale: true } : value;
}

/** Mark a reading unusable: zero headroom, limiting window pinned at 100%. */
function unavailable(value: BackendHeadroom, why: string): BackendHeadroom {
  return {
    ...value,
    headroom: 0,
    limiting: { label: why, percent: 100 },
    unavailable: why,
  };
}

/**
 * Overlay the run breaker. Applied on every read rather than cached: the
 * breaker opens and closes on run outcomes, not on the headroom clock.
 */
function withBreaker(value: BackendHeadroom, now: number): BackendHeadroom {
  if (value.unavailable) return value;
  const breaker = openBreaker(value.id, now);
  if (!breaker) return value;
  const mins = Math.max(1, Math.ceil((breaker.until - now) / 60_000));
  return unavailable(value, `breaker open ${mins}m — ${breaker.reason}`);
}

/** Headroom for every backend the config exposes, in config order. */
export async function collectBackendHeadroom(
  config: TalonConfig | undefined,
  options?: { force?: boolean; now?: number },
): Promise<BackendHeadroom[]> {
  const backends = listAvailableBackends(config);
  return Promise.all(
    backends.map(({ id, label }) =>
      getBackendHeadroom(id, label, config, options),
    ),
  );
}

/** One-line rendering shared by `/usage`, `plan_usage` and the router log. */
export function formatHeadroom(entry: BackendHeadroom): string {
  if (entry.unavailable) return `0% — unavailable: ${entry.unavailable}`;
  if (entry.source === "none") return "unmeasured — no usage signal";
  const pct = `${Math.round(entry.headroom * 100)}%${entry.model ? ` for ${entry.model}` : ""}`;
  const detail = `${entry.limiting?.label ?? "window"} ${Math.round(entry.limiting?.percent ?? 0)}% used`;
  const tag = entry.source === "ledger" ? " (local budget)" : "";
  const stale = entry.stale ? " (stale)" : "";
  return `${pct} — ${detail}${tag}${stale}`;
}

/** Test seam — drop every cached reading. */
export function resetHeadroomCacheForTest(): void {
  cache.clear();
}
