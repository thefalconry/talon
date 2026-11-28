/**
 * Kimi backend initialisation.
 */

import type { TalonConfig } from "../../core/config/index.js";
import type { FrontendName } from "../../core/agent-runtime/backend-registry.js";
import { log, logWarn } from "../../util/log.js";
import { getState } from "./state.js";
import { detectKimiAuth, KIMI_LOGIN_HINT } from "./auth.js";
import { refreshModels, resetModelCache } from "./models.js";

export function initKimiAgent(
  cfg: TalonConfig,
  getGatewayPort?: () => number,
  frontend?: FrontendName,
): void {
  const state = getState();
  state.config = cfg;
  if (getGatewayPort) state.gatewayPortFn = getGatewayPort;
  if (frontend) state.frontendName = frontend;
  state.systemPromptOverride = null;

  logAuth();
  resetModelCache();
  void refreshModels(true);
}

function logAuth(): void {
  const auth = detectKimiAuth();
  if (!auth.present) {
    logWarn(
      "agent",
      `Kimi: not signed in (${auth.problem}) — ${KIMI_LOGIN_HINT}.`,
    );
    return;
  }
  log(
    "agent",
    `Kimi auth: ${auth.accountLogin ? "Kimi account (kimi login)" : "API-key providers"}; ` +
      `providers: ${auth.providers.join(", ")}`,
  );
}
