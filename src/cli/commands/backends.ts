/**
 * `talon backends` — the run breakers the router keeps per backend
 * (core/engine/backend-router/breaker.ts).
 *
 *   talon backends [breakers]     backends whose breaker is open, and why
 *   talon backends reset <id>     close one by hand
 *
 * A breaker opens when runs on a backend keep failing (an expired login, a
 * plan limit) and keeps routed and pinned work off it for a cool-off. When
 * the operator knows the cause is gone — a re-login, a paid usage reset —
 * `reset` lets work through again at once instead of waiting it out.
 * Breakers live in the daemon's memory, so both subcommands need it running.
 */

import pc from "picocolors";
import { fetchGateway, requireGatewayPort } from "../daemon-api.js";

const USAGE = `
  ${pc.bold("talon backends")} — backend run breakers

    ${pc.cyan("breakers")}       backends whose breaker is open, and why (default)
    ${pc.cyan("reset")} <id>     close a backend's breaker now (e.g. after a usage reset)
`;

type OpenBreakerRow = {
  id: string;
  reason: string;
  until: number;
  limit: boolean;
};

async function listBreakers(): Promise<void> {
  const port = await requireGatewayPort();
  if (port === null) return;
  const body = (await fetchGateway(port, "/backends/breakers")) as {
    breakers?: OpenBreakerRow[];
  };
  const rows = body.breakers ?? [];
  if (rows.length === 0) {
    console.log(`\n  ${pc.green("●")} No backend breaker is open.\n`);
    return;
  }
  console.log(`\n  ${pc.bold("Open breakers")}\n`);
  for (const row of rows) {
    const mins = Math.max(1, Math.ceil((row.until - Date.now()) / 60_000));
    const kind = row.limit ? pc.dim(" (plan limit)") : "";
    console.log(
      `  ${pc.red("●")} ${pc.cyan(row.id)}${kind}  closes in ~${mins}m`,
    );
    console.log(pc.dim(`      ${row.reason}`));
  }
  console.log(pc.dim(`\n  Close one now with: talon backends reset <id>\n`));
}

async function resetBreaker(id: string | undefined): Promise<void> {
  if (!id) {
    console.error(`\n  ${pc.red("✖")} usage: talon backends reset <id>\n`);
    process.exitCode = 1;
    return;
  }
  const port = await requireGatewayPort();
  if (port === null) {
    process.exitCode = 1;
    return;
  }
  const body = (await fetchGateway(port, "/backends/reset", {
    method: "POST",
    body: JSON.stringify({ id }),
  })) as { ok?: boolean; wasOpen?: boolean; reason?: string; error?: string };
  if (!body.ok) {
    console.error(`\n  ${pc.red("✖")} ${body.error ?? "reset failed"}\n`);
    process.exitCode = 1;
    return;
  }
  if (body.wasOpen) {
    console.log(
      `\n  ${pc.green("✔")} Closed the breaker on ${pc.cyan(id)} ${pc.dim(`(was: ${body.reason ?? "failing"})`)}\n`,
    );
  } else {
    console.log(
      `\n  ${pc.green("●")} ${pc.cyan(id)} had no open breaker — nothing to do.\n`,
    );
  }
}

/** Route `talon backends <sub> …`. */
export async function runBackendsCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case "breakers":
    case "list":
      return listBreakers();
    case "reset":
      return resetBreaker(rest[0]);
    default:
      console.log(USAGE);
      if (sub !== "help" && sub !== "--help" && sub !== "-h") {
        process.exitCode = 1;
      }
  }
}
