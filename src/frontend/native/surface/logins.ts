/**
 * Backend sign-ins from a native client — the same core login flow as
 * Telegram's /auth panel (core/auth/login-flow.ts), over the bridge. A
 * client lists the logins, starts one, shows the human the page (and,
 * for Codex, the one-time code), then posts Claude's pasted code back to
 * `finish`, which waits for the CLI to exit and says how it went.
 */

import {
  activeLoginFlow,
  startLogin,
  type LoginBinaries,
} from "../../../core/auth/login-flow.js";
import {
  describeProviderStatus,
  isKnownAuthProvider,
  providerLabel,
  readAllProviderStatus,
} from "../../../core/auth/status.js";
import type { TalonConfig } from "../../../core/config/index.js";
import type {
  LoginFinishWire,
  LoginStartWire,
  LoginStatusWire,
} from "../protocol.js";

/** How long `finish` waits for the CLI before answering "pending". */
const FINISH_WAIT_MS = 120_000;

function binaries(config: TalonConfig): LoginBinaries {
  return {
    claude: config.claudeBinary,
    codex: process.env.TALON_CODEX_BINARY || config.codexBinary,
  };
}

export async function listLogins(): Promise<LoginStatusWire[]> {
  return (await readAllProviderStatus()).map((s) => ({
    provider: s.provider,
    label: providerLabel(s.provider),
    loggedIn: s.loggedIn,
    expired: s.expired,
    ...(s.account ? { account: s.account } : {}),
    ...(s.loginExpiresAt !== undefined ? { expiresAt: s.loginExpiresAt } : {}),
    summary: describeProviderStatus(s),
    pending: activeLoginFlow(s.provider) !== undefined,
  }));
}

/** Start a sign-in, or pick up the one already running for `provider`. */
export async function beginLogin(
  config: TalonConfig,
  provider: string,
): Promise<LoginStartWire> {
  if (!isKnownAuthProvider(provider))
    return { ok: false, error: `No login called "${provider}"` };
  const flow =
    activeLoginFlow(provider) ?? startLogin(provider, binaries(config));
  try {
    return { ok: true, ...(await flow.prompt) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Hand over Claude's code (when given) and wait for the CLI to finish. */
export async function finishLogin(
  provider: string,
  code?: string,
): Promise<LoginFinishWire> {
  const flow = isKnownAuthProvider(provider)
    ? activeLoginFlow(provider)
    : undefined;
  if (!flow)
    return { ok: false, reason: "none", error: "No sign-in is running" };
  if (code?.trim()) flow.submitCode(code);
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), FINISH_WAIT_MS);
  });
  const outcome = await Promise.race([flow.done, waited]);
  clearTimeout(timer);
  if (outcome === "pending") return { ok: false, reason: "pending" };
  if (outcome.ok) return { ok: true };
  return {
    ok: false,
    reason: outcome.reason,
    ...(outcome.detail ? { error: outcome.detail } : {}),
  };
}

export function cancelLogin(provider: string): { ok: boolean } {
  const flow = isKnownAuthProvider(provider)
    ? activeLoginFlow(provider)
    : undefined;
  flow?.cancel();
  return { ok: flow !== undefined };
}
