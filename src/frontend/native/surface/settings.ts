/**
 * Settings sync — lets a connected client read and change Talon's own
 * configuration, not just per-chat options. This is what pushes the companion
 * past read-only parity with the chat frontends: the app surfaces the daemon's
 * config and writes an allowlisted, safe subset back to `talon.json`, applying
 * the runtime-meaningful ones live (timezone, pulse/heartbeat timers, default
 * model).
 *
 * Only the keys in {@link EDITABLE} are accepted; anything else in an update is
 * ignored. Credentials and structural choices (tokens, backend, frontend) are
 * deliberately NOT editable here — those belong in a deliberate restart.
 */

import type { TalonConfig } from "../../../core/config/index.js";
import { persistConfigPatch } from "../../../core/config/persist.js";
import { setTimezone } from "../../../util/time.js";
import { resolveModel } from "../../../core/models/catalog.js";
import { getHealthStatus } from "../../../util/watchdog.js";
import { getActiveSessionCount } from "../../../storage/sessions.js";
import {
  startPulseTimer,
  stopPulseTimer,
} from "../../../core/background/pulse/pulse.js";
import {
  setHeartbeatModel,
  startHeartbeatTimer,
  stopHeartbeatTimer,
} from "../../../core/background/heartbeat/index.js";
import { log } from "../../../util/log.js";

/** Config keys a client may change through the bridge. */
export const EDITABLE = [
  "model",
  "botDisplayName",
  "timezone",
  "pulse",
  "pulseIntervalMs",
  "heartbeat",
  "heartbeatIntervalMinutes",
  "heartbeatModel",
  "dream",
] as const;

export type ConfigSnapshot = {
  backend: string;
  frontend: string;
  model: string;
  modelDisplay: string;
  botDisplayName: string;
  timezone: string;
  pulse: boolean;
  pulseIntervalMs: number;
  heartbeat: boolean;
  heartbeatIntervalMinutes: number;
  /** The heartbeat's own model; empty when it follows `model`. */
  heartbeatModel: string;
  /** The backend the heartbeat runs on, whose catalog `heartbeatModel` names. */
  heartbeatBackend: string;
  dream: boolean;
  editable: string[];
  health: {
    healthy: boolean;
    uptimeMs: number;
    sessions: number;
    messages: number;
    memoryMb: number;
  };
};

export function configSnapshot(config: TalonConfig): ConfigSnapshot {
  const h = getHealthStatus();
  return {
    backend: config.backend,
    frontend: Array.isArray(config.frontend)
      ? config.frontend[0]
      : config.frontend,
    model: config.model,
    modelDisplay: resolveModel(config.model)?.displayName ?? config.model,
    botDisplayName: config.botDisplayName,
    timezone: config.timezone ?? "",
    pulse: config.pulse,
    pulseIntervalMs: config.pulseIntervalMs,
    heartbeat: config.heartbeat,
    heartbeatIntervalMinutes: config.heartbeatIntervalMinutes,
    heartbeatModel: config.heartbeatModel ?? "",
    heartbeatBackend: config.heartbeatBackend ?? config.backend,
    dream: config.dream,
    editable: [...EDITABLE],
    health: {
      healthy: h.healthy,
      uptimeMs: h.uptimeMs,
      sessions: getActiveSessionCount(),
      messages: h.totalMessagesProcessed,
      memoryMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    },
  };
}

/** The free-text settings; returns whether `key` was one of them. */
function applyTextField(
  config: TalonConfig,
  key: string,
  value: unknown,
  persist: Record<string, unknown>,
): boolean {
  if (
    key !== "model" &&
    key !== "botDisplayName" &&
    key !== "timezone" &&
    key !== "heartbeatModel"
  ) {
    return false;
  }
  if (typeof value !== "string") return true;
  const text = value.trim();
  switch (key) {
    case "model":
    case "botDisplayName":
      if (text) config[key] = persist[key] = text;
      break;
    case "timezone":
      config.timezone = persist.timezone = text || undefined;
      setTimezone(config.timezone);
      break;
    case "heartbeatModel":
      // An empty string unpins it, so the heartbeat follows `model` again.
      config.heartbeatModel = persist.heartbeatModel = text || undefined;
      setHeartbeatModel(config.heartbeatModel);
      break;
  }
  return true;
}

/**
 * Apply an allowlisted config update: validate, mutate the live config object,
 * persist to talon.json, and re-arm runtime timers as needed. Returns the fresh
 * snapshot. Unknown / non-editable keys are ignored.
 */
export function applyConfigUpdate(
  config: TalonConfig,
  update: Record<string, unknown>,
): ConfigSnapshot {
  const allowed = new Set<string>(EDITABLE);
  const persist: Record<string, unknown> = {};
  let pulseChanged = false;
  let heartbeatChanged = false;

  for (const [key, value] of Object.entries(update)) {
    if (!allowed.has(key) || applyTextField(config, key, value, persist))
      continue;
    switch (key) {
      case "pulse":
        if (typeof value === "boolean") {
          config.pulse = value;
          persist.pulse = value;
          pulseChanged = true;
        }
        break;
      case "pulseIntervalMs":
        if (typeof value === "number" && value >= 60_000) {
          config.pulseIntervalMs = Math.round(value);
          persist.pulseIntervalMs = config.pulseIntervalMs;
          pulseChanged = true;
        }
        break;
      case "heartbeat":
        if (typeof value === "boolean") {
          config.heartbeat = value;
          persist.heartbeat = value;
          heartbeatChanged = true;
        }
        break;
      case "heartbeatIntervalMinutes":
        if (typeof value === "number" && value >= 5) {
          config.heartbeatIntervalMinutes = Math.round(value);
          persist.heartbeatIntervalMinutes = config.heartbeatIntervalMinutes;
          heartbeatChanged = true;
        }
        break;
      case "dream":
        if (typeof value === "boolean") {
          config.dream = value;
          persist.dream = value;
        }
        break;
    }
  }

  // Re-arm timers so toggles/intervals take effect now, not just next boot.
  if (pulseChanged) {
    stopPulseTimer();
    if (config.pulse) startPulseTimer(config.pulseIntervalMs);
  }
  if (heartbeatChanged) {
    stopHeartbeatTimer();
    if (config.heartbeat) startHeartbeatTimer(config.heartbeatIntervalMinutes);
  }

  if (Object.keys(persist).length > 0) {
    persistConfigPatch(persist);
    log("native", `Config updated: ${Object.keys(persist).join(", ")}`);
  }

  return configSnapshot(config);
}
