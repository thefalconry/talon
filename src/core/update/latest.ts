/**
 * `/update latest` — move this install to the newest published release,
 * whichever way it was installed:
 *
 *   - TrueNAS app (update.truenas set) → TrueNAS pulls and redeploys it
 *   - Docker container with the socket mounted → swapped onto the new image
 *   - npm global install → `npm install -g talon-agent@<version>`, restart
 *   - standalone binary / .deb / .rpm → the steps to run, since replacing
 *     a root-owned binary needs root
 *
 * `/update dev` (self-update.ts) is the git-checkout path; a bare
 * `/update` means dev.
 */

import crossSpawn from "cross-spawn";
import { inContainer } from "../layout/persistence.js";
import { isBunRuntime } from "../../util/runtime.js";
import { talonVersion } from "../../util/version.js";
import { hasDockerSocket, updateDockerContainer } from "./docker.js";
import type { UpdateHooks } from "./hooks.js";
import {
  isNewerVersion,
  latestReleaseVersion,
  RELEASE_REPO,
} from "./release.js";
import { getRepoRoot } from "./self-update.js";
import { redeployTrueNasApp, type TrueNasSettings } from "./truenas.js";

export type UpdateTarget = "dev" | "latest";

/** What a bare `/update` means: dev on a developer checkout, else latest. */
export function defaultUpdateTarget(config: {
  devBuild?: boolean;
}): UpdateTarget {
  return config.devBuild && getRepoRoot() ? "dev" : "latest";
}

/** `/update [dev|latest] [force]`; with neither named, `fallback`. */
export function parseUpdateArgs(
  args: string | undefined | null,
  fallback: UpdateTarget = "dev",
): {
  target: UpdateTarget;
  force: boolean;
} {
  const tokens = (args ?? "").trim().toLowerCase().split(/\s+/);
  const named = tokens.find(
    (t): t is UpdateTarget => t === "dev" || t === "latest",
  );
  return {
    target: named ?? fallback,
    force: tokens.some((t) => t === "force" || t === "--force"),
  };
}

type UpdateConfig = {
  update?: { truenas?: TrueNasSettings };
};

/** TrueNAS settings from config, else from TALON_TRUENAS_* (compose env). */
export function trueNasSettings(
  config: UpdateConfig,
  env: NodeJS.ProcessEnv = process.env,
): TrueNasSettings | null {
  if (config.update?.truenas) return config.update.truenas;
  const url = env.TALON_TRUENAS_URL?.trim();
  const apiKey = env.TALON_TRUENAS_API_KEY?.trim();
  if (!url || !apiKey) return null;
  const verify = env.TALON_TRUENAS_VERIFY_TLS?.trim().toLowerCase();
  return {
    url,
    apiKey,
    ...(env.TALON_TRUENAS_USER ? { username: env.TALON_TRUENAS_USER } : {}),
    ...(env.TALON_TRUENAS_APP ? { app: env.TALON_TRUENAS_APP } : {}),
    ...(verify ? { verifyTls: !["0", "false", "no"].includes(verify) } : {}),
  };
}

export type InstallKind =
  | { kind: "truenas"; settings: TrueNasSettings }
  | { kind: "docker" }
  | { kind: "container" }
  | { kind: "checkout" }
  | { kind: "npm" }
  | { kind: "package" }
  | { kind: "binary" };

const here = import.meta.dirname ?? "";

export function detectInstall(config: UpdateConfig): InstallKind {
  if (inContainer(process.env)) {
    const settings = trueNasSettings(config);
    if (settings) return { kind: "truenas", settings };
    return hasDockerSocket() ? { kind: "docker" } : { kind: "container" };
  }
  if (here.includes("~BUN") || here.includes("$bunfs"))
    return process.execPath === "/usr/bin/talon"
      ? { kind: "package" }
      : { kind: "binary" };
  if (getRepoRoot()) return { kind: "checkout" };
  return { kind: "npm" };
}

function helperCommand(): string[] {
  return isBunRuntime()
    ? ["bun", "src/update-helper.ts"]
    : ["node", "--import", "tsx", "src/update-helper.ts"];
}

function npmInstall(version: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    const child = crossSpawn(
      "npm",
      ["install", "-g", `talon-agent@${version}`],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
    child.on("error", (err) => done({ ok: false, output: err.message }));
    child.on("close", (code) => done({ ok: code === 0, output }));
  });
}

const releasePage = (version: string) =>
  `https://github.com/${RELEASE_REPO}/releases/tag/v${version}`;

function manualSteps(kind: InstallKind["kind"], version: string): string {
  switch (kind) {
    case "package":
      return (
        `v${version} is out. This Talon came from a .deb/.rpm, which needs root to replace — download the package for your machine from ${releasePage(version)} and run:\n` +
        `sudo apt install ./talon_${version}_<arch>.deb   (or: sudo dnf install ./talon-${version}-1.<arch>.rpm)\n` +
        "then restart Talon."
      );
    case "binary":
      return `v${version} is out. Download the binary for your machine from ${releasePage(version)}, put it in place of this one, and restart Talon.`;
    default:
      return (
        `v${version} is out. This container can't update itself yet. Either:\n` +
        "• on TrueNAS, give it an API key: set TALON_TRUENAS_URL and TALON_TRUENAS_API_KEY in the app's environment (docs/truenas.md), or\n" +
        "• on Docker, mount /var/run/docker.sock into it (docs/docker.md), or\n" +
        "• pull the new image and recreate the container yourself."
      );
  }
}

/**
 * Run `/update latest`. "restart" asks the caller to respawn this process;
 * "handoff" means TrueNAS or a helper container is replacing it; "none"
 * means nothing changed (already current, or the steps were explained).
 */
export async function updateToLatest(
  config: UpdateConfig,
  force: boolean,
  hooks: UpdateHooks,
): Promise<"restart" | "handoff" | "none"> {
  const install = detectInstall(config);
  if (install.kind === "checkout") {
    await hooks.say(
      "This Talon runs from a git checkout — `/update dev` pulls its branch instead.",
    );
    return "none";
  }
  const current = talonVersion();
  const latest = await latestReleaseVersion();
  if (!isNewerVersion(latest, current) && !force) {
    await hooks.say(`✅ Already on the latest release (v${current}).`);
    return "none";
  }
  switch (install.kind) {
    case "truenas":
      await hooks.say(`⏳ Updating v${current} → v${latest} through TrueNAS…`);
      await redeployTrueNasApp(install.settings, hooks);
      return "handoff";
    case "docker": {
      await hooks.say(`⏳ Updating v${current} → v${latest}…`);
      const result = await updateDockerContainer(
        latest,
        force,
        hooks,
        helperCommand(),
      );
      if (result === "current") {
        await hooks.say(`✅ This container already runs the v${latest} image.`);
        return "none";
      }
      return "handoff";
    }
    case "npm": {
      await hooks.say(`⏳ Installing talon-agent@${latest} with npm…`);
      const res = await npmInstall(latest);
      if (!res.ok) {
        await hooks.say(
          `⚠️ npm couldn't install it:\n${res.output.trim().slice(-1500)}\n\nRun \`npm install -g talon-agent@${latest}\` yourself (it may need sudo), then restart Talon.`,
        );
        return "none";
      }
      await hooks.say(`✅ Installed v${latest}.\n♻️ Restarting…`);
      hooks.beforeRestart();
      return "restart";
    }
    default:
      await hooks.say(manualSteps(install.kind, latest));
      return "none";
  }
}
