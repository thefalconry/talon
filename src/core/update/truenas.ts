/**
 * Updating a TrueNAS SCALE app from inside its own container, through the
 * TrueNAS JSON-RPC 2.0 WebSocket API (`/api/current`, 25.04 and later).
 *
 * The container cannot pull its own image, but TrueNAS can: log in with an
 * API key, pull the app's images while this process keeps serving, then
 * ask TrueNAS to redeploy the app. The redeploy stops this container, so
 * it is the last thing asked; TrueNAS finishes it on its own.
 *
 * Only `wss://` is spoken: TrueNAS revokes an API key that arrives over
 * plain HTTP.
 */

import WebSocket from "ws";
import type { UpdateHooks } from "./hooks.js";

export type TrueNasSettings = {
  url: string;
  apiKey: string;
  username?: string;
  app?: string;
  verifyTls?: boolean;
};

type RpcReply = {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: { reason?: string } };
};

const METHOD_NOT_FOUND = -32601;
const CALL_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 20 * 60_000;
const POLL_MS = 2_000;

class TrueNasError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** `https://nas.lan` / `nas.lan` / `wss://nas.lan/api/current` → the socket URL. */
export function trueNasSocketUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^(http|ws):\/\//i.test(trimmed))
    throw new TrueNasError(
      "The TrueNAS address must use https — TrueNAS revokes an API key sent over plain HTTP.",
    );
  const url = new URL(
    /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
  );
  url.protocol = "wss:";
  if (url.pathname === "/" || url.pathname === "")
    url.pathname = "/api/current";
  return url.toString();
}

class TrueNasClient {
  private nextId = 1;
  private readonly pending = new Map<number, (reply: RpcReply) => void>();

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      let reply: RpcReply;
      try {
        reply = JSON.parse(String(data)) as RpcReply;
      } catch {
        return;
      }
      const id = reply.id;
      if (!Number.isInteger(id) || !this.pending.has(id as number)) return;
      const settle = this.pending.get(id as number);
      this.pending.delete(id as number);
      if (typeof settle === "function") settle(reply);
    });
    ws.on("close", () => {
      for (const settle of this.pending.values())
        settle({ error: { message: "TrueNAS closed the connection" } });
      this.pending.clear();
    });
  }

  static connect(settings: TrueNasSettings): Promise<TrueNasClient> {
    const ws = new WebSocket(trueNasSocketUrl(settings.url), {
      rejectUnauthorized: settings.verifyTls ?? true,
      handshakeTimeout: CALL_TIMEOUT_MS,
    });
    return new Promise((resolve, reject) => {
      ws.once("open", () => resolve(new TrueNasClient(ws)));
      ws.once("error", (err) =>
        reject(new TrueNasError(`Couldn't reach TrueNAS: ${err.message}`)),
      );
    });
  }

  call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TrueNasError(`TrueNAS didn't answer ${method}`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error)
          reject(
            new TrueNasError(
              reply.error.data?.reason ??
                reply.error.message ??
                `${method} failed`,
              reply.error.code,
            ),
          );
        else resolve(reply.result as T);
      });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Log in with the API key: `auth.login_ex`, or the older call on 24.10. */
  async login(settings: TrueNasSettings): Promise<void> {
    try {
      const reply = await this.call<{ response_type?: string }>(
        "auth.login_ex",
        [
          {
            mechanism: "API_KEY_PLAIN",
            username: settings.username ?? "truenas_admin",
            api_key: settings.apiKey,
          },
        ],
      );
      if (reply?.response_type !== "SUCCESS")
        throw new TrueNasError(
          `TrueNAS refused the API key (${reply?.response_type ?? "no answer"})`,
        );
    } catch (err) {
      if (!(err instanceof TrueNasError) || err.code !== METHOD_NOT_FOUND)
        throw err;
      if (
        !(await this.call<boolean>("auth.login_with_api_key", [
          settings.apiKey,
        ]))
      )
        throw new TrueNasError("TrueNAS refused the API key");
    }
  }

  /** Wait for a job to finish; throws with its error when it fails. */
  async waitForJob(jobId: number, timeoutMs = PULL_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [job] = await this.call<
        Array<{ state?: string; error?: string | null }>
      >("core.get_jobs", [[["id", "=", jobId]]]);
      if (job?.state === "SUCCESS") return;
      if (job?.state === "FAILED" || job?.state === "ABORTED")
        throw new TrueNasError(job.error ?? `TrueNAS job ${jobId} failed`);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new TrueNasError("Pulling the image took too long");
  }

  close(): void {
    this.ws.close();
  }
}

/**
 * Pull the app's images, then hand the redeploy to TrueNAS. Resolves once
 * TrueNAS has taken the redeploy job; this container stops soon after.
 */
export async function redeployTrueNasApp(
  settings: TrueNasSettings,
  hooks: UpdateHooks,
): Promise<void> {
  const app = settings.app ?? "talon";
  const client = await TrueNasClient.connect(settings);
  try {
    await client.login(settings);
    const apps = await client.call<Array<{ name: string }>>("app.query", [
      [["name", "=", app]],
    ]);
    if (apps.length === 0)
      throw new TrueNasError(
        `TrueNAS has no app called "${app}" — set update.truenas.app to its name in Apps.`,
      );
    await hooks.say(`Pulling the new image for the TrueNAS app "${app}"…`);
    const pullJob = await client.call<number>("app.pull_images", [
      app,
      { redeploy: false },
    ]);
    await client.waitForJob(pullJob);
    await hooks.say(
      "♻️ Image pulled. TrueNAS is redeploying the app — back in a minute.",
    );
    hooks.beforeRestart();
    await client.call<number>("app.redeploy", [app]);
  } finally {
    client.close();
  }
}
