/**
 * `/admin <sub>` for the Markdown frontends (Discord, the native bridge):
 * stats, errors, chats, daily, pulse, cron, logs and kill. Telegram keeps
 * its HTML versions in telegram/admin/, which also do `broadcast`.
 */

import { readFileSync } from "node:fs";
import { files, dirs } from "../../util/paths.js";
import { tailFile } from "../../util/tail-file.js";
import type { TalonConfig } from "../../core/config/index.js";
import { getAllSessions } from "../../storage/sessions.js";
import { todayLogDate } from "../../storage/daily-log.js";
import { getChatSettings } from "../../storage/chat-settings.js";
import {
  getAllCronJobs,
  describeSchedule,
  nextRunAt,
} from "../../storage/cron.js";
import { getActiveCount } from "../../core/engine/dispatcher.js";
import { getPulseStatus } from "../../core/background/pulse/pulse.js";
import { getHealthStatus, getRecentErrors } from "../../util/watchdog.js";
import { formatDuration, formatModelLabel } from "./format.js";

export type AdminReportDeps = {
  config: TalonConfig;
  /** Reset one chat's session, the way `/reset` does in that chat. */
  kill: (chatId: string) => Promise<void>;
  /** A chat's name, when this frontend knows it. */
  chatTitle?: (chatId: string) => string | undefined;
  /** Raw text (log lines) as a code block this frontend can show. */
  codeBlock: (text: string) => string;
  send: (text: string) => Promise<void>;
};

const ADMIN_USAGE = [
  "**/admin subcommands**",
  "",
  "  stats    uptime, messages, memory",
  "  errors   last 5 errors",
  "  chats    list all active chats",
  "  daily    today's interaction log",
  "  pulse    pulse status per chat",
  "  cron     list all cron jobs",
  "  logs     last 20 lines of log",
  "  kill <chatId>  reset a chat session",
].join("\n");

const stamp = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 16).replace("T", " ");

function label(deps: AdminReportDeps, chatId: string): string {
  const title = deps.chatTitle?.(chatId);
  return title ? `**${title}** \`${chatId}\`` : `**\`${chatId}\`**`;
}

function chats(deps: AdminReportDeps): string {
  const sessions = getAllSessions();
  if (sessions.length === 0) return "No active sessions.";
  sessions.sort((a, b) => (b.info.lastActive || 0) - (a.info.lastActive || 0));
  const lines = sessions.map((s) => {
    const age = s.info.lastActive
      ? `${Math.round((Date.now() - s.info.lastActive) / 60000)}m ago`
      : "?";
    const model = formatModelLabel(
      getChatSettings(s.chatId).model ?? deps.config.model,
    );
    return `${label(deps, s.chatId)} — ${s.info.turns} turns | ${age} | ${model}`;
  });
  return `**Active chats (${sessions.length})**\n\n` + lines.join("\n");
}

function stats(): string {
  const h = getHealthStatus();
  const sessions = getAllSessions();
  const turns = sessions.reduce((s, x) => s + x.info.turns, 0);
  const mem = process.memoryUsage();
  return [
    "**🦅 Talon Stats**",
    "",
    `**Uptime:** ${formatDuration(h.uptimeMs)}`,
    `**Messages:** ${h.totalMessagesProcessed}`,
    `**Sessions:** ${sessions.length}`,
    `**Turns:** ${turns}`,
    `**Last active:** ${h.msSinceLastMessage < 60000 ? "now" : formatDuration(h.msSinceLastMessage) + " ago"}`,
    "",
    `**Memory:** ${(mem.heapUsed / 1024 / 1024).toFixed(1)}MB heap / ${(mem.rss / 1024 / 1024).toFixed(1)}MB rss`,
    `**Queue:** ${getActiveCount()}`,
    `**Errors:** ${h.recentErrorCount}`,
  ].join("\n");
}

function errors(): string {
  const recent = getRecentErrors(5);
  if (recent.length === 0) return "No recent errors.";
  const lines = recent.map(
    (e) =>
      `\`[${new Date(e.timestamp).toISOString().slice(11, 19)}]\` ${e.message.slice(0, 200)}`,
  );
  return `**Recent Errors (${recent.length})**\n\n` + lines.join("\n\n");
}

function cron(): string {
  const jobs = getAllCronJobs();
  if (jobs.length === 0) return "No cron jobs.";
  const lines = jobs.map((j) => {
    const nextMs = nextRunAt(j);
    const last = j.lastRunAt ? stamp(j.lastRunAt) : "never";
    const next = nextMs ? stamp(nextMs) : "?";
    return `${j.enabled ? "✓" : "✗"} **${j.name}** — \`${describeSchedule(j)}\` | ${j.type} | runs: ${j.runCount} | last: ${last} | next: ${next}`;
  });
  return `**Cron Jobs (${jobs.length})**\n\n` + lines.join("\n\n");
}

function pulse(deps: AdminReportDeps): string {
  const status = getPulseStatus();
  if (status.length === 0) return "No pulse chats.";
  const lines = status.map(
    (p) => `${p.enabled ? "✓" : "✗"} ${label(deps, p.chatId)}`,
  );
  return `**Pulse (${status.length})**\n\n` + lines.join("\n");
}

function logs(deps: AdminReportDeps): string {
  try {
    return deps.codeBlock(tailFile(files.log));
  } catch {
    return `Could not read ${files.log}`;
  }
}

function daily(deps: AdminReportDeps): string {
  const today = todayLogDate();
  try {
    const content = readFileSync(`${dirs.logs}/${today}.md`, "utf-8");
    const lines = content.trim().split("\n").slice(-30).join("\n");
    return `**Daily log (${today})**\n\n${deps.codeBlock(lines)}`;
  } catch {
    return `No daily log for ${today}.`;
  }
}

async function kill(deps: AdminReportDeps, target?: string): Promise<string> {
  if (!target) return "Usage: /admin kill <chatId>";
  await deps.kill(target);
  return `Session ${target} reset.`;
}

/** Run one `/admin` subcommand; anything unknown gets the usage listing. */
export async function runAdminSubcommand(
  subcommand: string,
  argsRaw: string,
  deps: AdminReportDeps,
): Promise<void> {
  const rest = argsRaw.split(/\s+/).filter(Boolean);
  const reports: Record<string, () => string | Promise<string>> = {
    chats: () => chats(deps),
    stats,
    errors,
    cron,
    pulse: () => pulse(deps),
    logs: () => logs(deps),
    daily: () => daily(deps),
    kill: () => kill(deps, rest[0]),
  };
  const run = Object.hasOwn(reports, subcommand)
    ? reports[subcommand]!
    : () => ADMIN_USAGE;
  await deps.send(await run());
}
