/**
 * Kimi Code authentication.
 *
 * The CLI authenticates in one of two ways, both recorded in
 * `$KIMI_CODE_HOME/config.toml` (default `~/.kimi-code/config.toml`):
 *
 *   - A Kimi account, signed in with `kimi login` (device-code OAuth;
 *     `--region global` for kimi.ai accounts, the default region is
 *     kimi.com). The login writes a `[providers."managed:kimi-code"]`
 *     entry that carries an `oauth` reference; the tokens themselves live
 *     in the CLI's own credential store, which Talon never opens.
 *   - API-key providers added with `kimi provider add` / `catalog`
 *     (OpenRouter, Moonshot, ...).
 *
 * Detection reads only section headers and the presence of an `oauth`
 * key — never a value, so no token or API key passes through Talon.
 * Headless runs reuse whatever the CLI is signed in with.
 */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { userHome } from "../../util/fs-path.js";

/** The provider id `kimi login` writes (see the CLI's KIMI_CODE_PROVIDER_NAME). */
const KIMI_ACCOUNT_PROVIDER = "managed:kimi-code";

/** What the owner runs to sign in. kimi.ai (international) accounts need the region. */
export const KIMI_LOGIN_HINT =
  "run `kimi login --region global` (kimi.ai account) or `kimi login` (kimi.com account) on the Talon host";

/**
 * The CLI's data root: `KIMI_CODE_HOME` when set, else `~/.kimi-code`
 * (the same resolution kimi itself uses). It holds config.toml and the
 * session transcripts.
 */
export function kimiHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = userHome(),
): string {
  return env.KIMI_CODE_HOME?.trim() || join(home, ".kimi-code");
}

/** Where the CLI stores its configuration. Env override for tests. */
export function kimiConfigPath(override?: string): string {
  return (
    override ||
    process.env.TALON_KIMI_CONFIG_FILE ||
    join(kimiHome(), "config.toml")
  );
}

export interface KimiAuthInfo {
  /** At least one usable provider is configured. */
  present: boolean;
  /** Signed in to a Kimi account via `kimi login`. */
  accountLogin: boolean;
  /** Configured provider ids, in file order. */
  providers: string[];
  /** Why config could not be read or has no providers. */
  problem?: string;
  path: string;
}

/** `"managed:kimi-code"` → `managed:kimi-code`; bare keys pass through. */
function unquoteKey(key: string): string {
  const k = key.trim();
  return k.length >= 2 && k.startsWith('"') && k.endsWith('"')
    ? k.slice(1, -1)
    : k;
}

/**
 * Split `providers.<id>[.<sub>]` from a TOML table header into the
 * provider id and the optional sub-table. Quoted ids may contain dots
 * and colons (`"managed:kimi-code"`).
 */
function providerHeader(
  header: string,
): { id: string; sub?: string } | undefined {
  const m = /^providers\.("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)(?:\.(.+))?$/.exec(
    header.trim(),
  );
  if (!m?.[1]) return undefined;
  return { id: unquoteKey(m[1]), ...(m[2] ? { sub: m[2].trim() } : {}) };
}

/**
 * Parse provider ids and which of them carry an OAuth reference, from the
 * raw config text. Reads key names only; values are never captured.
 */
function parseKimiProviders(raw: string): {
  providers: string[];
  oauthProviders: Set<string>;
} {
  const providers: string[] = [];
  const oauthProviders = new Set<string>();
  let current: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const header = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header?.[1]) {
      const p = providerHeader(header[1]);
      current = p?.id;
      if (p && !providers.includes(p.id)) providers.push(p.id);
      if (p?.sub === "oauth") oauthProviders.add(p.id);
      continue;
    }
    if (current && /^\s*oauth\s*=/.test(line)) oauthProviders.add(current);
  }
  return { providers, oauthProviders };
}

/** Read `config.toml` and report how the CLI is signed in. */
export function detectKimiAuth(configPath?: string): KimiAuthInfo {
  const path = kimiConfigPath(configPath);
  const base: KimiAuthInfo = {
    present: false,
    accountLogin: false,
    providers: [],
    path,
  };
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return { ...base, problem: `no config file at ${path}` };
  }

  const { providers, oauthProviders } = parseKimiProviders(raw);
  if (providers.length === 0) {
    return { ...base, problem: `no providers configured in ${path}` };
  }
  return {
    present: true,
    accountLogin:
      providers.includes(KIMI_ACCOUNT_PROVIDER) &&
      oauthProviders.has(KIMI_ACCOUNT_PROVIDER),
    providers,
    path,
  };
}

/** True for stderr or error text indicative of auth failure. */
export function isKimiAuthFailure(text: string): boolean {
  return /unauthori[sz]ed|authentication (?:required|failed)|(?:invalid|no|missing) (?:api[ _]?key|credentials)|please (?:run kimi login|configure provider)|not logged in|login (?:required|expired)|OAuthUnauthorized|401 Unauthorized|403 Forbidden/i.test(
    text,
  );
}

/** Turn an auth failure into an actionable error. */
export function kimiAuthError(cause?: unknown): Error {
  const err = new Error(
    `Kimi Code CLI is not signed in (or its login expired): ${KIMI_LOGIN_HINT}, ` +
      "then check with `talon doctor`.",
  );
  if (cause !== undefined) (err as Error & { cause?: unknown }).cause = cause;
  return err;
}
