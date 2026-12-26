/**
 * Updating a plain Docker container from inside itself, through the Docker
 * Engine API on a mounted socket (`/var/run/docker.sock`).
 *
 * A container can't recreate itself — stopping it ends the process doing
 * the work — so the update pulls the new image here, then starts a
 * short-lived helper from that image which swaps the containers:
 * stop and rename the old one, create its replacement with the same
 * settings on the new image, start it, and remove the old one. Should the
 * replacement fail to come up, the helper puts the old container back.
 *
 * Settings the old image supplied (its Env, Labels, Cmd, Entrypoint…) are
 * left to the new image instead of being copied, so a release that
 * changes them takes effect; only what the operator set is carried over.
 */

import { existsSync } from "node:fs";
import { request } from "node:http";
import { hostname } from "node:os";
import type { UpdateHooks } from "./hooks.js";

const DOCKER_SOCKET = "/var/run/docker.sock";

/** The Engine API socket: DOCKER_HOST when it names a unix socket. */
function socketPath(): string {
  const host = process.env.DOCKER_HOST ?? "";
  return host.startsWith("unix://")
    ? host.slice("unix://".length)
    : DOCKER_SOCKET;
}

class DockerError extends Error {}

type Reply = { status: number; body: string };

function dockerRequest(
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socketPath(),
        // One connection per call. A pooled one can be dead by the next call
        // (the engine restarted, or closed it as idle) and fails with EPIPE.
        agent: false,
        path,
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (data += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: data }),
        );
      },
    );
    req.on("error", (err) =>
      reject(new DockerError(`Docker socket: ${err.message}`)),
    );
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function docker<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const reply = await dockerRequest(method, path, body);
  if (reply.status >= 400) {
    let message = reply.body;
    try {
      message =
        (JSON.parse(reply.body) as { message?: string }).message ?? message;
    } catch {
      /* plain-text error */
    }
    throw new DockerError(`Docker ${method} ${path.split("?")[0]}: ${message}`);
  }
  return (reply.body ? JSON.parse(reply.body) : undefined) as T;
}

type ContainerConfig = {
  Image?: string;
  Hostname?: string;
  User?: string;
  Env?: string[];
  Labels?: Record<string, string>;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  WorkingDir?: string;
  Healthcheck?: unknown;
  [key: string]: unknown;
};

type Container = {
  Id: string;
  Name: string;
  Image: string;
  Config: ContainerConfig;
  HostConfig: Record<string, unknown> & { GroupAdd?: string[] };
  Mounts?: Array<{ Source?: string; Destination?: string }>;
  NetworkSettings?: { Networks?: Record<string, Record<string, unknown>> };
};

type Image = { Id: string; Config?: ContainerConfig };

export function hasDockerSocket(): boolean {
  return existsSync(socketPath());
}

/** `ghcr.io/a/b:1.2.3` → repository and tag (default "latest"). */
export function splitImageRef(ref: string): { repo: string; tag: string } {
  const at = ref.indexOf("@");
  const bare = at >= 0 ? ref.slice(0, at) : ref;
  const colon = bare.lastIndexOf(":");
  if (colon > bare.lastIndexOf("/"))
    return { repo: bare.slice(0, colon), tag: bare.slice(colon + 1) };
  return { repo: bare, tag: "latest" };
}

/**
 * The image to move to: the same reference for a moving tag (`latest`,
 * `5.41`), or the new version when the container is pinned to an exact one.
 */
export function targetImageRef(current: string, version: string): string {
  const { repo, tag } = splitImageRef(current);
  return /^v?\d+\.\d+\.\d+$/.test(tag)
    ? `${repo}:${version}`
    : `${repo}:${tag}`;
}

async function pullImage(ref: string): Promise<void> {
  const { repo, tag } = splitImageRef(ref);
  const reply = await dockerRequest(
    "POST",
    `/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
  );
  // The pull streams JSON lines; a failure can arrive as one of them
  // after a 200.
  const failed = reply.body
    .split("\n")
    .map((line) => {
      try {
        return (JSON.parse(line) as { error?: string }).error;
      } catch {
        return undefined;
      }
    })
    .find(Boolean);
  if (reply.status >= 400 || failed)
    throw new DockerError(`Couldn't pull ${ref}: ${failed ?? reply.body}`);
}

const inspect = (id: string) =>
  docker<Container>("GET", `/containers/${encodeURIComponent(id)}/json`);

/** This process's own container (its hostname is the short id by default). */
function selfContainer(id = hostname()): Promise<Container> {
  return inspect(id);
}

/**
 * Pull the release image and hand the swap to a helper container. Resolves
 * "current" when the container already runs that image, "handoff" once the
 * helper is running (this container stops shortly after).
 */
export async function updateDockerContainer(
  version: string,
  force: boolean,
  hooks: UpdateHooks,
  helperCommand: string[],
): Promise<"current" | "handoff"> {
  const self = await selfContainer();
  const target = targetImageRef(self.Config.Image ?? "", version);
  await hooks.say(`Pulling ${target}…`);
  await pullImage(target);
  const image = await docker<Image>(
    "GET",
    `/images/${encodeURIComponent(target)}/json`,
  );
  if (image.Id === self.Image && !force) return "current";

  const socket =
    self.Mounts?.find((m) => m.Destination === DOCKER_SOCKET)?.Source ??
    DOCKER_SOCKET;
  const helperName = `${self.Name.replace(/^\//, "")}-updater`;
  await docker(
    "DELETE",
    `/containers/${encodeURIComponent(helperName)}?force=true`,
  ).catch(() => {});
  const helper = await docker<{ Id: string }>(
    "POST",
    `/containers/create?name=${encodeURIComponent(helperName)}`,
    {
      Image: target,
      User: self.Config.User,
      Entrypoint: helperCommand.slice(0, 1),
      Cmd: [...helperCommand.slice(1), self.Id, target],
      WorkingDir: "/app",
      HostConfig: {
        AutoRemove: true,
        Binds: [`${socket}:${DOCKER_SOCKET}`],
        ...(self.HostConfig.GroupAdd
          ? { GroupAdd: self.HostConfig.GroupAdd }
          : {}),
      },
    },
  );
  await hooks.say(`♻️ Restarting on ${target} — back in a minute.`);
  hooks.beforeRestart();
  await docker("POST", `/containers/${helper.Id}/start`);
  return "handoff";
}

/** Drop what the old image supplied, so the new image's own values apply. */
export function operatorConfig(
  config: ContainerConfig,
  oldImage: ContainerConfig,
  oldId: string,
): ContainerConfig {
  const imageEnv = new Set(oldImage.Env ?? []);
  const labels = Object.fromEntries(
    Object.entries(config.Labels ?? {}).filter(
      ([k, v]) => oldImage.Labels?.[k] !== v,
    ),
  );
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const out: ContainerConfig = {
    ...config,
    Env: (config.Env ?? []).filter((e) => !imageEnv.has(e)),
    Labels: labels,
  };
  for (const key of [
    "Cmd",
    "Entrypoint",
    "WorkingDir",
    "User",
    "Healthcheck",
  ] as const)
    if (same(config[key], oldImage[key])) delete out[key];
  // The default hostname is the old container's short id.
  if (config.Hostname && oldId.startsWith(config.Hostname)) delete out.Hostname;
  return out;
}

function endpoint(settings: Record<string, unknown>): Record<string, unknown> {
  const { IPAMConfig, Links, Aliases, DriverOpts, MacAddress } = settings;
  return { IPAMConfig, Links, Aliases, DriverOpts, MacAddress };
}

/**
 * The helper's half: replace container `oldId` with one on `image`.
 * Runs in its own container, so stopping the old one doesn't stop it.
 */
export async function replaceContainer(
  oldId: string,
  image: string,
  log: (line: string) => void = () => {},
): Promise<void> {
  const old = await inspect(oldId);
  const oldImage = await docker<Image>("GET", `/images/${old.Image}/json`);
  const name = old.Name.replace(/^\//, "");
  const parked = `${name}-old-${Date.now()}`;
  const networks = Object.entries(old.NetworkSettings?.Networks ?? {});
  const [first, ...rest] = networks;

  log(`Stopping ${name}`);
  await docker("POST", `/containers/${old.Id}/stop?t=30`).catch(() => {});
  await docker(
    "POST",
    `/containers/${old.Id}/rename?name=${encodeURIComponent(parked)}`,
  );

  let createdId: string | undefined;
  try {
    const created = await docker<{ Id: string }>(
      "POST",
      `/containers/create?name=${encodeURIComponent(name)}`,
      {
        ...operatorConfig(old.Config, oldImage.Config ?? {}, old.Id),
        Image: image,
        HostConfig: old.HostConfig,
        ...(first
          ? {
              NetworkingConfig: {
                EndpointsConfig: { [first[0]]: endpoint(first[1]) },
              },
            }
          : {}),
      },
    );
    createdId = created.Id;
    for (const [net, settings] of rest)
      await docker("POST", `/networks/${encodeURIComponent(net)}/connect`, {
        Container: created.Id,
        EndpointConfig: endpoint(settings),
      });
    await docker("POST", `/containers/${created.Id}/start`);
    log(`Started ${name} on ${image}`);
  } catch (err) {
    log(`Replacement failed, restoring the old container: ${String(err)}`);
    if (createdId)
      await docker("DELETE", `/containers/${createdId}?force=true`).catch(
        () => {},
      );
    await docker(
      "POST",
      `/containers/${old.Id}/rename?name=${encodeURIComponent(name)}`,
    );
    await docker("POST", `/containers/${old.Id}/start`);
    throw err;
  }
  await docker("DELETE", `/containers/${old.Id}`).catch(() => {});
}
