/**
 * `/update latest` on Docker — against a fake Engine API on a unix socket
 * (DOCKER_HOST), so the pull, the helper hand-off and the container swap
 * run their real HTTP without a Docker daemon.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:os", async (orig) => ({
  ...(await orig<typeof import("node:os")>()),
  hostname: () => "abc123",
}));

import {
  operatorConfig,
  replaceContainer,
  splitImageRef,
  targetImageRef,
  updateDockerContainer,
} from "../core/update/docker.js";

type Call = { method: string; path: string; body: unknown };

// The fake Engine API listens on a unix socket path. Node on Windows only
// listens on named pipes (\\.\pipe\...), so a plain path fails there before
// any test runs. Docker and TrueNAS installs are Linux-only anyway, so the
// socket suites run on POSIX; the pure image-reference tests run everywhere.
const posixSockets = process.platform !== "win32";

const dir = mkdtempSync(join(tmpdir(), "talon-docker-"));
const sock = join(dir, "docker.sock");
let server: Server;
let calls: Call[];
let failStart: boolean;
let pulledImageId: string;

const OLD = {
  Id: "abc123def",
  Name: "/talon",
  Image: "sha256:old",
  Config: {
    Image: "ghcr.io/thefalconry/talon:latest",
    Hostname: "abc123",
    User: "568:568",
    Env: ["PATH=/usr/bin", "TALON_RUNTIME=bun", "TZ=Etc/UTC"],
    Labels: { "org.opencontainers.image.version": "5.41.2", mine: "yes" },
    Cmd: ["bun", "src/index.ts"],
  },
  HostConfig: {
    Binds: ["/mnt/tank/apps/talon:/data"],
    RestartPolicy: { Name: "unless-stopped" },
  },
  Mounts: [{ Source: "/run/docker.sock", Destination: "/var/run/docker.sock" }],
  NetworkSettings: {
    Networks: {
      app_default: { Aliases: ["talon"], IPAMConfig: null, NetworkID: "n1" },
      proxy: { Aliases: null, NetworkID: "n2" },
    },
  },
};

const OLD_IMAGE = {
  Id: "sha256:old",
  Config: {
    Env: ["PATH=/usr/bin", "TALON_RUNTIME=bun"],
    Labels: { "org.opencontainers.image.version": "5.41.2" },
    Cmd: ["bun", "src/index.ts"],
  },
};

function reply(
  res: import("node:http").ServerResponse,
  status: number,
  body?: unknown,
) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

beforeEach(async () => {
  if (!posixSockets) return;
  calls = [];
  failStart = false;
  pulledImageId = "sha256:new";
  process.env.DOCKER_HOST = `unix://${sock}`;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const path = req.url ?? "";
      calls.push({
        method: req.method ?? "",
        path,
        body: raw ? JSON.parse(raw) : undefined,
      });
      if (path.startsWith("/containers/abc123") && path.endsWith("/json"))
        return reply(res, 200, OLD);
      if (path.startsWith("/images/create")) {
        res.writeHead(200);
        return res.end('{"status":"Pulling"}\n{"status":"Done"}\n');
      }
      if (path === "/images/sha256:old/json") return reply(res, 200, OLD_IMAGE);
      if (path.startsWith("/images/"))
        return reply(res, 200, { Id: pulledImageId });
      if (path.startsWith("/containers/create"))
        return reply(res, 201, { Id: "new999" });
      if (path === "/containers/new999/start" && failStart)
        return reply(res, 500, { message: "port is already allocated" });
      return reply(res, 204);
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
});

afterEach(async () => {
  if (!posixSockets) return;
  delete process.env.DOCKER_HOST;
  await new Promise<void>((r) => server.close(() => r()));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const hooks = () => ({ say: vi.fn(), beforeRestart: vi.fn() });

describe("image references", () => {
  it("splits repo and tag, defaulting to latest", () => {
    expect(splitImageRef("ghcr.io/a/talon:5.1.0")).toEqual({
      repo: "ghcr.io/a/talon",
      tag: "5.1.0",
    });
    expect(splitImageRef("localhost:5000/talon")).toEqual({
      repo: "localhost:5000/talon",
      tag: "latest",
    });
  });

  it("keeps a moving tag and moves an exact pin to the new version", () => {
    expect(targetImageRef("ghcr.io/a/talon:latest", "5.42.0")).toBe(
      "ghcr.io/a/talon:latest",
    );
    expect(targetImageRef("ghcr.io/a/talon:5.41", "5.42.0")).toBe(
      "ghcr.io/a/talon:5.41",
    );
    expect(targetImageRef("ghcr.io/a/talon:5.41.2", "5.42.0")).toBe(
      "ghcr.io/a/talon:5.42.0",
    );
  });

  it("carries only what the operator set, not what the old image supplied", () => {
    const cfg = operatorConfig(OLD.Config, OLD_IMAGE.Config, OLD.Id);
    expect(cfg.Env).toEqual(["TZ=Etc/UTC"]);
    expect(cfg.Labels).toEqual({ mine: "yes" });
    expect(cfg.Cmd).toBeUndefined();
    expect(cfg.Hostname).toBeUndefined();
    expect(cfg.User).toBe("568:568");
  });
});

describe.skipIf(!posixSockets)("updateDockerContainer", () => {
  it("pulls, then starts a helper on the new image that swaps the container", async () => {
    const h = hooks();
    const result = await updateDockerContainer("5.42.0", false, h, [
      "bun",
      "src/update-helper.ts",
    ]);

    expect(result).toBe("handoff");
    expect(
      calls.some(
        (c) =>
          c.path ===
          "/images/create?fromImage=ghcr.io%2Fthefalconry%2Ftalon&tag=latest",
      ),
    ).toBe(true);
    const create = calls.find(
      (c) => c.path === "/containers/create?name=talon-updater",
    )!;
    expect(create.body).toMatchObject({
      Image: "ghcr.io/thefalconry/talon:latest",
      Entrypoint: ["bun"],
      Cmd: [
        "src/update-helper.ts",
        "abc123def",
        "ghcr.io/thefalconry/talon:latest",
      ],
      HostConfig: {
        AutoRemove: true,
        Binds: ["/run/docker.sock:/var/run/docker.sock"],
      },
    });
    expect(calls.at(-1)!.path).toBe("/containers/new999/start");
    expect(h.beforeRestart).toHaveBeenCalledOnce();
  });

  it("stops when the container already runs the pulled image", async () => {
    pulledImageId = "sha256:old";
    const h = hooks();
    expect(await updateDockerContainer("5.42.0", false, h, ["bun"])).toBe(
      "current",
    );
    expect(calls.some((c) => c.path.startsWith("/containers/create"))).toBe(
      false,
    );
    expect(h.beforeRestart).not.toHaveBeenCalled();
  });
});

describe.skipIf(!posixSockets)("replaceContainer", () => {
  it("parks the old container, recreates it on the new image and removes the old", async () => {
    await replaceContainer("abc123def", "ghcr.io/thefalconry/talon:latest");
    const paths = calls.map((c) => `${c.method} ${c.path.split("?")[0]}`);
    expect(paths).toEqual([
      "GET /containers/abc123def/json",
      "GET /images/sha256:old/json",
      "POST /containers/abc123def/stop",
      "POST /containers/abc123def/rename",
      "POST /containers/create",
      "POST /networks/proxy/connect",
      "POST /containers/new999/start",
      "DELETE /containers/abc123def",
    ]);
    const create = calls.find((c) => c.path.startsWith("/containers/create"))!;
    expect(create.path).toBe("/containers/create?name=talon");
    expect(create.body).toMatchObject({
      Image: "ghcr.io/thefalconry/talon:latest",
      Env: ["TZ=Etc/UTC"],
      HostConfig: OLD.HostConfig,
      NetworkingConfig: {
        EndpointsConfig: { app_default: { Aliases: ["talon"] } },
      },
    });
  });

  it("puts the old container back when the new one won't start", async () => {
    failStart = true;
    await expect(
      replaceContainer("abc123def", "ghcr.io/thefalconry/talon:latest"),
    ).rejects.toThrow(/port is already allocated/);
    const tail = calls.slice(-3).map((c) => `${c.method} ${c.path}`);
    expect(tail).toEqual([
      "DELETE /containers/new999?force=true",
      "POST /containers/abc123def/rename?name=talon",
      "POST /containers/abc123def/start",
    ]);
  });
});
