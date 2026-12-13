import type { RouteHost } from "./host.js";
import type { BridgeRoutes } from "./table.js";
import { describePrincipal } from "../credentials/principal.js";
import { upgradeCredential } from "../credentials/upgrade.js";
import { clientAddress } from "../client-address.js";
import { asString } from "./params.js";

export function authRoutes(
  host: RouteHost,
): Pick<
  BridgeRoutes,
  | "GET /auth/whoami"
  | "POST /auth/upgrade"
  | "GET /auth/logins"
  | "POST /auth/login"
  | "POST /auth/login/finish"
  | "POST /auth/login/cancel"
> {
  const { json, readJson, handlers: h } = host;
  return {
    // ── Credential self-service ────────────────────────────────────────

    // Which credential this is, what it may do, and whether the daemon
    // wants it upgraded (shared token) or rotated (operator request).
    "GET /auth/whoami": ({ res, principal }) => {
      if (!principal)
        return json(res, 401, { ok: false, error: "Unauthorized" });
      json(res, 200, describePrincipal(principal, host.credentials));
    },

    // Trade the shared token (or this credential) for a per-device one.
    // The reply is the only copy of the new token anywhere.
    "POST /auth/upgrade": async ({ req, res, principal }) => {
      if (!principal)
        return json(res, 401, { ok: false, error: "Unauthorized" });
      const body = await readJson(req);
      const reply = await upgradeCredential(
        host.credentials,
        principal,
        body,
        clientAddress(req),
      );
      res.setHeader("Cache-Control", "no-store");
      json(res, reply.status, reply.body);
    },

    // ── Backend sign-ins ───────────────────────────────────────────────
    // Always 200: ok/error is an application result the client renders.

    "GET /auth/logins": async ({ res }) =>
      json(res, 200, { logins: await h.listLogins() }),
    "POST /auth/login": async ({ req, res }) => {
      const body = await readJson(req);
      const reply = await h.startLogin(asString(body.provider) ?? "");
      res.setHeader("Cache-Control", "no-store");
      json(res, 200, reply);
    },
    "POST /auth/login/finish": async ({ req, res }) => {
      const body = await readJson(req);
      json(
        res,
        200,
        await h.finishLogin(asString(body.provider) ?? "", asString(body.code)),
      );
    },
    "POST /auth/login/cancel": async ({ req, res }) => {
      const body = await readJson(req);
      json(res, 200, h.cancelLogin(asString(body.provider) ?? ""));
    },
  };
}
