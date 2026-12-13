/**
 * Admin subcommand handlers — invoked from /admin <sub> [args].
 *
 * The reports are shared with the native bridge (presentation/admin-report).
 * Output is delivered via the `send` callback so the caller (commands.ts)
 * can route it through the proper interaction follow-up.
 */

import type { TalonConfig } from "../../core/config/index.js";
import type { Gateway } from "../../core/engine/gateway.js";
import { resetSession, getAllSessions } from "../../storage/sessions.js";
import { markContextCleared } from "../../storage/history.js";
import { runAdminSubcommand } from "../presentation/admin-report.js";
import {
  DISCORD_MAX_TEXT,
  DISCORD_SAFE_RESERVE,
  escapeForCodeBlock,
} from "./formatting.js";

/**
 * Headroom for a fenced ```code``` block inside a 2000-char message: the
 * fences eat ~8 chars; SAFE_RESERVE covers headers/leading prose, and the
 * extra 200 leaves room for the daily log's header line.
 */
const CODE_BLOCK_BUDGET = DISCORD_MAX_TEXT - DISCORD_SAFE_RESERVE - 200;

type Send = (text: string) => Promise<void>;

export async function handleAdminSubcommand(
  subcommand: string,
  argsRaw: string,
  config: TalonConfig,
  gateway: Gateway,
  send: Send,
): Promise<void> {
  if (subcommand === "broadcast") {
    const text = argsRaw.trim();
    if (!text) return send("Usage: /admin broadcast <text>");
    // For Discord, broadcast iterates over registered chats and posts to
    // each. We don't pull a global send helper here to avoid coupling, so
    // we just report the count for the operator.
    return send(
      `Broadcast not wired in Discord yet. ${getAllSessions().length} active sessions would receive: "${text.slice(0, 200)}"`,
    );
  }
  await runAdminSubcommand(subcommand, argsRaw, {
    config,
    kill: async (chatId) => {
      resetSession(chatId);
      markContextCleared(chatId); // soft reset: history rows are kept
      gateway?.backend?.sessions?.resetChat?.(chatId);
    },
    codeBlock: (text) =>
      "```\n" + escapeForCodeBlock(text).slice(0, CODE_BLOCK_BUDGET) + "\n```",
    send,
  });
}
