/**
 * `/update [dev|latest] [force]`. `dev` pulls, reinstalls, runs setup and
 * restarts a developer build in a git checkout; `latest` moves any install
 * to the newest release (core/update/latest.ts). A bare `/update` is dev on
 * a developer checkout and latest everywhere else.
 */

import { respawnSelf } from "../../../core/daemon/respawn.js";
import { armProvisionReport } from "../../../core/plugin/provision-journal.js";
import {
  defaultUpdateTarget,
  parseUpdateArgs,
  updateToLatest,
} from "../../../core/update/latest.js";
import {
  describeCheckpoint,
  getRepoRoot,
  runSelfUpdate,
  type UpdateResult,
} from "../../../core/update/self-update.js";
import { fence } from "./format.js";
import type { NativeCommandContext } from "./types.js";

function describeFailure(res: UpdateResult): string {
  if (res.checkpointRefused)
    return (
      `🛑 Update refused: ${res.error ?? "the pre-update checkpoint failed"}\n\n` +
      "Send `/update dev force` to update without a checkpoint."
    );
  const note = res.checkpoint ? `\n${describeCheckpoint(res.checkpoint)}` : "";
  const tail = res.steps[res.steps.length - 1]?.output ?? "";
  return (
    `⚠️ Update failed: ${res.error ?? "unknown error"}` +
    note +
    (tail ? `\n\n${fence(tail.slice(-4000))}` : "")
  );
}

async function updateLatest(
  ctx: NativeCommandContext,
  force: boolean,
): Promise<void> {
  const outcome = await updateToLatest(ctx.runtime.config, force, {
    say: (text) => ctx.reply(text),
    beforeRestart: () => armProvisionReport("native", ctx.entry.id),
  });
  if (outcome === "restart") respawnSelf("native /update latest");
}

export async function updateCommand(ctx: NativeCommandContext): Promise<void> {
  const { config } = ctx.runtime;
  const { target, force } = parseUpdateArgs(
    ctx.arg,
    defaultUpdateTarget(config),
  );
  if (target === "latest") return updateLatest(ctx, force);
  const repoRoot = config.devBuild ? getRepoRoot() : null;
  if (!repoRoot) {
    ctx.reply(
      "`/update dev` only works on a developer build running from a git checkout. `/update latest` moves this Talon to the newest release.",
    );
    return;
  }
  const remote = config.update?.remote ?? "origin";
  const branch = config.update?.branch ?? "main";
  ctx.reply(
    `⏳ Updating from \`${remote}/${branch}\`` +
      (force ? " (forced: a failed checkpoint will not stop it)" : "") +
      "…",
  );
  const res = await runSelfUpdate({
    remote,
    branch,
    setup: config.update?.setup,
    repoRoot,
    force,
  });
  if (res.checkpointRefused || !res.ok) {
    ctx.reply(describeFailure(res));
    return;
  }
  if (!res.changed) {
    ctx.reply(
      `✅ Already up to date at \`${res.before ?? "?"}\` — no restart needed.`,
    );
    return;
  }
  const note = res.checkpoint ? `\n${describeCheckpoint(res.checkpoint)}` : "";
  ctx.reply(
    `✅ Updated \`${res.before ?? "?"}\` → \`${res.after ?? "?"}\`.${note}\n♻️ Restarting…`,
  );
  // The successor reports any provisioning changes back to this chat.
  armProvisionReport("native", ctx.entry.id);
  respawnSelf("native /update");
}
