/**
 * The sub-agent runner — backend/model resolution, settlement precedence,
 * the four terminal states, backend release, and the task/bus trail.
 *
 * The backend is a fake `BackgroundRunner` registered in the real pool, the
 * same harness `job-oneshot.test.ts` uses, so acquisition and release are
 * exercised for real rather than mocked away.
 *
 * Not covered here: orphan eviction after a timeout. That is
 * `runIsolatedAgent`'s discipline (tested in `job-oneshot.test.ts`); asserting
 * it through the runner would mean waiting out the 30s abort grace.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type {
  Backend,
  BackgroundRunner,
  ModelCatalog,
} from "../core/agent-runtime/capabilities.js";
import { composeBackend } from "../core/agent-runtime/capabilities.js";
import {
  clearBackends,
  registerBackend,
  type BackendFactory,
} from "../core/agent-runtime/backend-registry.js";
import type {
  ExecuteParams,
  ExecuteResult,
  OneShotAgentParams,
} from "../core/types.js";
import type { TalonConfig } from "../core/config/index.js";
import {
  cleanupBackendPool,
  initBackendPool,
  resetBackendPoolForTest,
} from "../core/engine/backend-controller/index.js";
import {
  agentContextLabel,
  agentRegistry,
  clampTimeout,
  initAgents,
  killAgent,
  recordInterimMessage,
  spawnAgent,
  type AgentParent,
} from "../core/agents/index.js";
import { taskTable } from "../core/tasks/index.js";
import { getTrail } from "../core/agents/trail.js";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentScratchDir,
  setScratchRootForTest,
} from "../core/agents/scratch.js";
import { bus } from "../core/bus/index.js";

// The plan-aware router, stubbed. These tests assert what the runner ASKS
// it and what it does with the answer; how it decides is
// backend-router.test.ts's job.
const chooseBackend = vi.hoisted(() =>
  vi.fn(
    async (request: {
      chatBackendId: string;
    }): Promise<{
      backendId: string;
      reason: string;
      routed: boolean;
      headroom?: unknown;
    }> => ({
      backendId: request.chatBackendId,
      reason: "no candidates",
      routed: false,
    }),
  ),
);
// Headroom reads, stubbed: unmeasured by default, so the guard only bites
// in the tests that hand it a reading.
const unmeasured = (id: string, label: string) => ({
  id,
  label,
  headroom: 0,
  source: "none" as const,
  fetchedAt: 0,
});
const getBackendHeadroom = vi.hoisted(() =>
  vi.fn(
    async (
      id: string,
      label: string,
    ): Promise<{
      id: string;
      label: string;
      headroom: number;
      source: "plan" | "ledger" | "none";
      fetchedAt: number;
      limiting?: { label: string; percent: number; resetsAt?: string };
      unavailable?: string;
    }> => ({ id, label, headroom: 0, source: "none", fetchedAt: 0 }),
  ),
);
const openBreaker = vi.hoisted(() =>
  vi.fn(
    (
      _id: string,
    ): { reason: string; until: number; limit: boolean } | undefined =>
      undefined,
  ),
);
vi.mock("../core/engine/backend-router/index.js", () => ({
  chooseBackend,
  openBreaker,
  getBackendHeadroom,
  recordBackendRunUsage: vi.fn(),
  recordBackendRunFailure: vi.fn(),
  recordBackendRunSuccess: vi.fn(),
  taskClassForEffort: (effort?: string) =>
    effort === "high" || effort === "xhigh" ? "reasoning" : undefined,
}));

const CHAT: AgentParent = { kind: "chat", chatId: "42", numericChatId: 42 };
const STUB_CONFIG = { backend: "claude" } as unknown as TalonConfig;
const STUB_CTX = { getBridgePort: () => 0, frontendName: "terminal" as const };

/** A catalog that knows exactly one model id and defaults to it. */
function catalog(known = "sonnet"): ModelCatalog {
  return {
    resolveModelInfo: async (query: string) =>
      query === known
        ? {
            kind: "exact" as const,
            storedValue: known,
            model: { id: known, name: known } as never,
          }
        : { kind: "missing" as const },
    getDefaultModelId: () => known,
    getRawModelInfo: async () => undefined,
  };
}

function backendFactory(
  id: string,
  backend: Backend,
  cleanup?: () => void,
): BackendFactory {
  return {
    id,
    label: id,
    async init() {
      return { backend, cleanup };
    },
  };
}

type OneShot = BackgroundRunner["runOneShotAgent"];

/**
 * Pool with a capability-less "claude" as the chat's backend and a
 * background-capable "codex" that is only ever acquired transiently — so a
 * leaked holder shows up immediately as a missing `cleanup` call.
 */
async function withBackend(
  run: OneShot,
  extras: {
    cleanup?: () => void;
    models?: ModelCatalog;
    config?: TalonConfig;
  } = {},
): Promise<void> {
  registerBackend(
    backendFactory("claude", composeBackend({ id: "claude", label: "claude" })),
  );
  registerBackend(
    backendFactory(
      "codex",
      composeBackend({
        id: "codex",
        label: "codex",
        background: { runOneShotAgent: run },
        models: extras.models ?? catalog(),
      }),
      extras.cleanup,
    ),
  );
  await initBackendPool(extras.config ?? STUB_CONFIG, STUB_CTX);
}

/** Spawn on the transient background backend. */
function spawn(overrides: Record<string, unknown> = {}) {
  return spawnAgent({
    brief: "investigate the thing",
    label: "probe",
    parent: CHAT,
    backendId: "codex",
    ...overrides,
  });
}

/** Wait for an agent's own settlement (the runner settles asynchronously). */
function settled(agentId: string) {
  return agentRegistry.waitForSettle(agentId, 8_000);
}

const execute = vi.fn(
  async (_params: ExecuteParams): Promise<ExecuteResult> => ({
    text: "",
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    bridgeMessageCount: 0,
  }),
);

beforeEach(async () => {
  await cleanupBackendPool();
  resetBackendPoolForTest();
  clearBackends();
  agentRegistry.resetForTest();
  execute.mockClear();
  chooseBackend.mockClear();
  chooseBackend.mockImplementation(
    async (request: { chatBackendId: string }) => ({
      backendId: request.chatBackendId,
      reason: "no candidates",
      routed: false,
    }),
  );
  getBackendHeadroom.mockReset();
  getBackendHeadroom.mockImplementation(async (id, label) =>
    unmeasured(id, label),
  );
  openBreaker.mockReset();
  openBreaker.mockReturnValue(undefined);
  initAgents({ execute });
});

afterEach(async () => {
  await cleanupBackendPool();
  resetBackendPoolForTest();
  clearBackends();
  agentRegistry.resetForTest();
});

describe("spawnAgent routing", () => {
  it("never asks the router when the caller pinned a backend", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true, backendId: "codex" });
    expect(chooseBackend).not.toHaveBeenCalled();
    if (outcome.ok) expect(outcome.routing).toBeUndefined();
  });

  it("routes an unpinned spawn from the parent's backend", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "most headroom 92%",
      routed: true,
    });

    const outcome = await spawn({ backendId: undefined });
    expect(chooseBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "subagent",
        // The chat role's backend — what the agent would have inherited.
        chatBackendId: "claude",
      }),
    );
    expect(outcome).toMatchObject({ ok: true, backendId: "codex" });
    if (!outcome.ok) return;
    expect(outcome.routing).toBe("most headroom 92%");
    await settled(outcome.agentId);
    expect(run).toHaveBeenCalledOnce();
  });

  it("derives the task class from effort alone", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "most headroom 50%",
      routed: true,
    });

    const outcome = await spawn({
      backendId: undefined,
      reasoningEffort: "xhigh",
    });
    expect(chooseBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        hints: { taskClass: "reasoning", effort: "xhigh" },
      }),
    );
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("passes a model through as a pin rather than a preference", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "pinned",
      routed: false,
    });

    const outcome = await spawn({ backendId: undefined, model: "sonnet" });
    expect(chooseBackend).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: "sonnet" }),
    );
    // reason "pinned" is not a routing decision, so nothing is surfaced.
    if (outcome.ok) {
      expect(outcome.routing).toBeUndefined();
      await settled(outcome.agentId);
    }
  });
});

/** A catalog offering two models, defaulting to the first. */
function twoModels(defaultId: string, other: string): ModelCatalog {
  return {
    resolveModelInfo: async (query: string) =>
      query === defaultId || query === other
        ? {
            kind: "exact" as const,
            storedValue: query,
            model: { id: query, name: query } as never,
          }
        : { kind: "missing" as const },
    getDefaultModelId: () => defaultId,
    getRawModelInfo: async () => undefined,
  };
}

/** Register a live parent agent on `backendId`/`model`. */
function liveParent(backendId: string, model: string): AgentParent {
  const parent = agentRegistry.register(
    { label: "parent", brief: "b", parent: CHAT, backendId },
    {
      maxConcurrent: 10,
      maxDepth: 2,
      defaultTimeoutMs: 60_000,
      stallTimeoutMs: 0,
      minHeadroomPct: 0,
    },
  );
  if (!parent.ok) throw new Error(parent.error);
  agentRegistry.start(parent.record.id, {
    model,
    abort: new AbortController(),
  });
  return { kind: "agent", agentId: parent.record.id };
}

describe("spawnAgent default model", () => {
  it("prefers backendDefaults over the backend's built-in default", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run, {
      models: twoModels("sonnet", "haiku"),
      config: {
        ...STUB_CONFIG,
        backendDefaults: { codex: "haiku" },
      } as TalonConfig,
    });
    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true, model: "haiku" });
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("ignores a backendDefaults entry the backend does not offer", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run, {
      models: twoModels("sonnet", "haiku"),
      config: {
        ...STUB_CONFIG,
        backendDefaults: { codex: "retired-model" },
      } as TalonConfig,
    });
    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true, model: "sonnet" });
    if (outcome.ok) await settled(outcome.agentId);
  });
});

describe("spawnAgent inheritance and allowlist", () => {
  it("a child of an agent inherits its backend and model without routing", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run, { models: twoModels("sonnet", "haiku") });
    const parent = liveParent("codex", "haiku");

    const outcome = await spawnAgent({ brief: "b", label: "kid", parent });
    expect(outcome).toMatchObject({
      ok: true,
      backendId: "codex",
      model: "haiku",
    });
    expect(chooseBackend).not.toHaveBeenCalled();
    if (!outcome.ok) return;
    await settled(outcome.agentId);
    const params = run.mock.calls[0]?.[0] as OneShotAgentParams;
    expect(params.model).toBe("haiku");
  });

  it("a child that names a model keeps it on the routed path", async () => {
    await withBackend(
      vi.fn<OneShot>(async () => {}),
      {
        models: twoModels("sonnet", "haiku"),
      },
    );
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "pinned",
      routed: false,
    });
    const parent = liveParent("codex", "haiku");
    const outcome = await spawnAgent({
      brief: "b",
      label: "kid",
      parent,
      model: "sonnet",
    });
    expect(outcome).toMatchObject({ ok: true, model: "sonnet" });
    expect(chooseBackend).toHaveBeenCalled();
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("refuses a backend outside agents.allowedBackends with a clear error", async () => {
    initAgents({ execute, caps: { allowedBackends: ["claude"] } });
    await withBackend(vi.fn<OneShot>(async () => {}));
    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain('Backend "codex" is not allowed');
    expect(outcome.error).toContain("agents.allowedBackends: claude");
    expect(agentRegistry.list()).toEqual([]);
  });

  it("refuses an inherited backend outside the allowlist too", async () => {
    initAgents({ execute, caps: { allowedBackends: ["claude"] } });
    await withBackend(vi.fn<OneShot>(async () => {}));
    const parent = liveParent("codex", "sonnet");
    const outcome = await spawnAgent({ brief: "b", label: "kid", parent });
    expect(outcome.ok).toBe(false);
  });

  it("falls back to the inherited backend when routing picks a disallowed one", async () => {
    initAgents({ execute, caps: { allowedBackends: ["claude"] } });
    const run = vi.fn<OneShot>(async () => {});
    for (const id of ["claude", "codex"] as const) {
      registerBackend(
        backendFactory(
          id,
          composeBackend({
            id,
            label: id,
            background: { runOneShotAgent: run },
            models: catalog(),
          }),
        ),
      );
    }
    await initBackendPool(STUB_CONFIG, STUB_CTX);
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "most headroom",
      routed: true,
    });
    const outcome = await spawn({ backendId: undefined });
    expect(outcome).toMatchObject({ ok: true, backendId: "claude" });
    if (!outcome.ok) return;
    expect(outcome.routing).toBeUndefined();
    await settled(outcome.agentId);
  });

  it("allows any backend when the allowlist is empty", async () => {
    initAgents({ execute, caps: { allowedBackends: [] } });
    await withBackend(vi.fn<OneShot>(async () => {}));
    const outcome = await spawn();
    expect(outcome.ok).toBe(true);
    if (outcome.ok) await settled(outcome.agentId);
  });
});

describe("spawnAgent resolution", () => {
  it("runs on the chosen backend's default model with an agent context label", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);

    const outcome = await spawn();
    expect(outcome).toMatchObject({
      ok: true,
      backendId: "codex",
      model: "sonnet",
    });
    if (!outcome.ok) return;
    await settled(outcome.agentId);

    const params = run.mock.calls[0]?.[0] as OneShotAgentParams;
    expect(params.model).toBe("sonnet");
    expect(params.contextLabel).toBe(agentContextLabel(outcome.agentId));
    expect(params.prompt).toContain("investigate the thing");
    expect(params.systemPrompt).toContain(outcome.agentId);
    expect(params.systemPrompt).toContain("report_result");
  });

  it("appends the pre-flight lane to the brief only when asked", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);

    const withLane = await spawn({ preflight: true });
    const without = await spawn({ preflight: false });
    if (!withLane.ok || !without.ok) throw new Error("spawn refused");
    await settled(withLane.agentId);
    await settled(without.agentId);

    const prompts = run.mock.calls.map(
      (call) => (call[0] as OneShotAgentParams).prompt,
    );
    const lane = prompts.filter((p) => p.includes("npm run preflight"));
    expect(lane).toHaveLength(1);
    expect(lane[0]).toContain("investigate the thing");
    expect(lane[0]).toContain("run_preflight");
  });

  it("inherits the parent chat's backend when none is given", async () => {
    const run = vi.fn<OneShot>(async () => {});
    registerBackend(
      backendFactory(
        "claude",
        composeBackend({
          id: "claude",
          label: "claude",
          background: { runOneShotAgent: run },
          models: catalog("opus"),
        }),
      ),
    );
    await initBackendPool(STUB_CONFIG, STUB_CTX);

    const outcome = await spawnAgent({
      brief: "b",
      label: "l",
      parent: CHAT,
    });
    expect(outcome).toMatchObject({
      ok: true,
      backendId: "claude",
      model: "opus",
    });
  });

  it("rejects an explicit model the backend does not offer, leaving no record", async () => {
    await withBackend(async () => {});
    const outcome = await spawn({ model: "not-a-model" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("not selectable");
    expect(agentRegistry.list()).toEqual([]);
  });

  it("refuses a backend with no background capability, leaving no record", async () => {
    await withBackend(async () => {});
    const outcome = await spawn({ backendId: "claude" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("cannot host a sub-agent");
    expect(agentRegistry.list()).toEqual([]);
  });

  it("releases the transient backend instance once the run settles", async () => {
    const cleanup = vi.fn();
    await withBackend(async () => {}, { cleanup });
    const outcome = await spawn();
    if (!outcome.ok) return;
    await settled(outcome.agentId);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("releases the transient backend instance even when the run throws", async () => {
    const cleanup = vi.fn();
    await withBackend(
      async () => {
        throw new Error("boom");
      },
      { cleanup },
    );
    const outcome = await spawn();
    if (!outcome.ok) return;
    await settled(outcome.agentId);
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe("spawnAgent settlement", () => {
  it("settles done with the reported result, recording usage", async () => {
    await withBackend(async (params) => {
      const id = params.contextLabel.slice("agent:".length);
      agentRegistry.report(id, { summary: "found it", details: "evidence" });
      return { inputTokens: 10, outputTokens: 2, cacheRead: 0, cacheWrite: 0 };
    });
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("done");
    expect(record?.result).toEqual({
      summary: "found it",
      details: "evidence",
    });
    expect(record?.usage?.inputTokens).toBe(10);
  });

  it("ends a run that keeps going after it reported, and settles it done", async () => {
    initAgents({ execute, caps: { reportGraceMs: 20 } });
    await withBackend(
      (params) =>
        new Promise((_, reject) => {
          const id = params.contextLabel.slice("agent:".length);
          params.abortController.signal.addEventListener("abort", () =>
            reject(new Error("aborted by signal")),
          );
          agentRegistry.report(id, { summary: "found it" });
        }),
    );
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("done");
    expect(record?.result).toEqual({ summary: "found it" });
    expect(record?.error).toBeUndefined();
  });

  it("does not end a run that has not reported", async () => {
    initAgents({ execute, caps: { reportGraceMs: 1 } });
    let aborted = false;
    await withBackend(async (params) => {
      await new Promise((r) => setTimeout(r, 30));
      aborted = params.abortController.signal.aborted;
      params.onAssistantText?.("answer");
    });
    const outcome = await spawn();
    if (!outcome.ok) return;
    await settled(outcome.agentId);
    expect(aborted).toBe(false);
  });

  it("still settles killed when a kill lands during the wind-down", async () => {
    initAgents({ execute, caps: { reportGraceMs: 10_000 } });
    await withBackend(
      (params) =>
        new Promise((_, reject) => {
          const id = params.contextLabel.slice("agent:".length);
          params.abortController.signal.addEventListener("abort", () =>
            reject(new Error("aborted by signal")),
          );
          agentRegistry.report(id, { summary: "found it" });
          agentRegistry.requestKill(id);
        }),
    );
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("killed");
  });

  it("falls back to the last assistant text when nothing was reported", async () => {
    await withBackend(async (params) => {
      params.onAssistantText?.("first pass");
      params.onAssistantText?.("  final answer  ");
    });
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("done");
    expect(record?.result).toEqual({ summary: "final answer" });
  });

  it("fails when there was neither a report nor any text", async () => {
    await withBackend(async () => {});
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("failed");
    expect(record?.result).toBeNull();
    expect(record?.error).toContain("empty run");
  });

  it("settles failed when the run throws", async () => {
    await withBackend(async () => {
      throw new Error("backend exploded");
    });
    const outcome = await spawn();
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("failed");
    expect(record?.error).toContain("backend exploded");
  });

  it("settles timed_out after aborting the run", async () => {
    let aborted = false;
    await withBackend(
      (params) =>
        new Promise<void>((_resolve, reject) => {
          params.abortController.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted by timeout"));
          });
        }),
    );
    const outcome = await spawn({ timeoutMs: 40 });
    if (!outcome.ok) return;
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("timed_out");
    expect(record?.error).toMatch(/timed out/);
    expect(aborted).toBe(true);
  });

  it("settles killed when killAgent aborts the run, and the task agrees", async () => {
    await withBackend(
      (params) =>
        new Promise<void>((_resolve, reject) => {
          const stop = (): void => reject(new Error("aborted"));
          if (params.abortController.signal.aborted) stop();
          params.abortController.signal.addEventListener("abort", stop);
        }),
    );
    const outcome = await spawn();
    if (!outcome.ok) return;
    // Let the run register its task before killing it.
    await vi.waitFor(() =>
      expect(agentRegistry.get(outcome.agentId)?.taskId).toBeDefined(),
    );
    expect(killAgent(outcome.agentId)).toBe(true);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("killed");

    const task = taskTable.list().find((entry) => entry.id === record?.taskId);
    expect(task).toMatchObject({
      kind: "agent",
      state: "killed",
      label: "probe",
    });
  });

  it("settles killed when the backend swallows the kill and returns", async () => {
    // The agy and codex one-shots log the abort and return normally.
    let running = false;
    await withBackend(
      (params) =>
        new Promise<void>((resolve) => {
          running = true;
          params.onAssistantText?.("partial answer");
          if (params.abortController.signal.aborted) resolve();
          params.abortController.signal.addEventListener("abort", () =>
            resolve(),
          );
        }),
    );
    const outcome = await spawn();
    if (!outcome.ok) return;
    // Kill inside the backend call, not during startup, which settles apart.
    await vi.waitFor(() => expect(running).toBe(true));
    expect(killAgent(outcome.agentId)).toBe(true);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("killed");

    const task = taskTable.list().find((entry) => entry.id === record?.taskId);
    expect(task).toMatchObject({ state: "killed" });
  });

  it("kills a settled agent's still-running children", async () => {
    let childId: string | undefined;
    await withBackend(async (params) => {
      const parentId = params.contextLabel.slice("agent:".length);
      if (childId) return;
      const child = agentRegistry.register(
        {
          label: "child",
          brief: "b",
          parent: { kind: "agent", agentId: parentId },
          backendId: "codex",
        },
        {
          maxConcurrent: 10,
          maxDepth: 2,
          defaultTimeoutMs: 1000,
          stallTimeoutMs: 0,
          minHeadroomPct: 0,
        },
      );
      if (child.ok) {
        childId = child.record.id;
        agentRegistry.start(childId, {
          model: "sonnet",
          abort: new AbortController(),
        });
      }
      params.onAssistantText?.("done");
    });
    const outcome = await spawn();
    if (!outcome.ok) return;
    await settled(outcome.agentId);
    expect(childId).toBeDefined();
    // Reaping happens after the settlement the test awaited on.
    await vi.waitFor(() =>
      expect(agentRegistry.killRequested(childId as string)).toBe(true),
    );
  });
});

describe("spawnAgent observability", () => {
  it("publishes spawned before settled and wakes the parent chat", async () => {
    const seen: string[] = [];
    const off = bus.subscribeAll((event) => {
      if (event.type.startsWith("agent.")) seen.push(event.type);
    });
    await withBackend(async (params) => {
      params.onAssistantText?.("done");
    });
    const outcome = await spawn();
    if (!outcome.ok) {
      off();
      return;
    }
    await settled(outcome.agentId);
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    off();

    expect(seen[0]).toBe("agent.spawned");
    expect(seen).toContain("agent.settled");
    expect(seen).toContain("agent.message");
    const wake = execute.mock.calls[0]?.[0];
    expect(wake?.chatId).toBe("42");
    expect(wake?.source).toBe("agent");
    expect(wake?.senderName).toBe("Agent");
    expect(wake?.prompt).toContain("AGENT FINISHED");
    expect(wake?.prompt).toContain(outcome.agentId);
    expect(wake?.prompt).toContain("probe");
  });
});

describe("timeouts, the watchdog and the trail", () => {
  /** A run that only ends when aborted, after doing some visible work. */
  function busyThenHang(): OneShot {
    return async (params) => {
      await params.appendLog?.(
        '\n**Tool call:** `Write`\n```json\n{\n  "file_path": "/tmp/work.ts"\n}\n```\n',
      );
      params.onAssistantText?.("wrote the first half");
      await new Promise<void>((_resolve, reject) => {
        const stop = (): void => reject(new Error("aborted"));
        if (params.abortController.signal.aborted) stop();
        params.abortController.signal.addEventListener("abort", stop);
      });
    };
  }

  it("has no hard timeout by default, and a ceiling caps it when set", async () => {
    expect(clampTimeout(undefined)).toBeUndefined();
    expect(clampTimeout(5_000_000)).toBe(5_000_000);
    expect(clampTimeout(10)).toBe(30_000);
    initAgents({ execute, caps: { maxTimeoutMs: 60_000 } });
    expect(clampTimeout(undefined)).toBe(60_000);
    expect(clampTimeout(5_000_000)).toBe(60_000);
    initAgents({ execute, caps: { defaultTimeoutMs: 45_000 } });
    expect(clampTimeout(undefined)).toBe(45_000);
  });

  it("applies the global ceiling to a spawn that set no timeout", async () => {
    initAgents({ execute, caps: { maxTimeoutMs: 40, stallTimeoutMs: 0 } });
    await withBackend(busyThenHang());
    const outcome = await spawn();
    if (!outcome.ok) throw new Error(outcome.error);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("timed_out");
  });

  it("kills a stalled run, warns the parent first, and reports its trail", async () => {
    initAgents({ execute, caps: { stallTimeoutMs: 30 } });
    await withBackend(busyThenHang());
    const outcome = await spawn();
    if (!outcome.ok) throw new Error(outcome.error);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("timed_out");
    expect(record?.error).toMatch(/stalled/);
    expect(record?.inboxDepth).toBeGreaterThanOrEqual(1);
    expect(record?.trail?.files).toEqual(["/tmp/work.ts"]);
    expect(record?.trail?.notes).toEqual(["wrote the first half"]);

    await vi.waitFor(() => {
      const prompts = execute.mock.calls.map((c) => c[0].prompt);
      expect(prompts.some((p) => p.includes("[Watchdog]"))).toBe(true);
      expect(
        prompts.some(
          (p) => p.includes("AGENT FINISHED") && p.includes("/tmp/work.ts"),
        ),
      ).toBe(true);
    });
  });

  it("hands a killed run's interim messages and files to its parent", async () => {
    initAgents({ execute, caps: { stallTimeoutMs: 0 } });
    await withBackend(busyThenHang());
    const outcome = await spawn();
    if (!outcome.ok) throw new Error(outcome.error);
    await vi.waitFor(() =>
      expect(agentRegistry.get(outcome.agentId)?.taskId).toBeDefined(),
    );
    recordInterimMessage(outcome.agentId, "schema migrated");
    await vi.waitFor(() =>
      expect(getTrail(outcome.agentId)?.snapshot().files).toEqual([
        "/tmp/work.ts",
      ]),
    );
    killAgent(outcome.agentId);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("killed");
    expect(record?.trail?.messages).toEqual(["schema migrated"]);
    await vi.waitFor(() => {
      const report = execute.mock.calls
        .map((c) => c[0].prompt)
        .find((p) => p.includes("AGENT FINISHED"));
      expect(report).toContain("schema migrated");
      expect(report).toContain("/tmp/work.ts");
    });
  });
});

describe("private scratch dir", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "talon-scratch-test-"));
    setScratchRootForTest(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("exports its own TMPDIR to the run, names it in the brief, and removes it on success", async () => {
    let seen: { env?: Record<string, string>; existed: boolean } = {
      existed: false,
    };
    const run = vi.fn<OneShot>(async (params) => {
      const dir = params.env?.TMPDIR;
      seen = {
        ...(params.env ? { env: { ...params.env } } : {}),
        existed: dir ? existsSync(dir) : false,
      };
      if (dir) writeFileSync(join(dir, "scratch.txt"), "x");
      params.onAssistantText?.("done");
    });
    await withBackend(run);
    const outcome = await spawn();
    if (!outcome.ok) throw new Error(outcome.error);
    await settled(outcome.agentId);

    const dir = agentScratchDir(outcome.agentId);
    expect(dir.startsWith(root)).toBe(true);
    expect(seen.env).toEqual({ TMPDIR: dir, TMP: dir, TEMP: dir });
    expect(seen.existed).toBe(true);
    const params = run.mock.calls[0]?.[0] as OneShotAgentParams;
    expect(params.systemPrompt).toContain(dir);
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
  });

  it("keeps the scratch dir when the run fails", async () => {
    await withBackend(async (params) => {
      writeFileSync(join(params.env!.TMPDIR!, "evidence.log"), "boom");
      throw new Error("backend exploded");
    });
    const outcome = await spawn();
    if (!outcome.ok) throw new Error(outcome.error);
    const record = await settled(outcome.agentId);
    expect(record?.state).toBe("failed");
    const dir = agentScratchDir(outcome.agentId);
    // give the post-settle cleanup its chance to (wrongly) run
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(join(dir, "evidence.log"))).toBe(true);
  });
});

describe("spawnAgent headroom guard", () => {
  /** A plan reading with `left` percent of headroom. */
  function plan(id: string, left: number) {
    return {
      id,
      label: id,
      headroom: left / 100,
      source: "plan" as const,
      fetchedAt: 0,
      limiting: {
        label: "5h",
        percent: 100 - left,
        resetsAt: "2026-10-20T18:00:00Z",
      },
    };
  }

  it("refuses a pinned spawn below the floor, naming headroom, reset and force", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    getBackendHeadroom.mockResolvedValue(plan("codex", 21));

    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("21% headroom");
    expect(outcome.error).toContain("5h 79% used");
    expect(outcome.error).toContain("2026-10-20T18:00:00Z");
    expect(outcome.error).toContain("agents.minHeadroomPct");
    expect(outcome.error).toContain("force: true");
    expect(getBackendHeadroom).toHaveBeenCalledWith(
      "codex",
      "codex",
      expect.anything(),
    );
    expect(run).not.toHaveBeenCalled();
    // A refused spawn claims no slot.
    expect(agentRegistry.listForChat("42")).toHaveLength(0);
  });

  it("refuses a model-pinned spawn the router passed through as pinned", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "pinned",
      routed: false,
    });
    getBackendHeadroom.mockResolvedValue(plan("codex", 10));

    const outcome = await spawn({ backendId: undefined, model: "sonnet" });
    expect(outcome).toMatchObject({ ok: false });
  });

  it("uses the router's own reading of a routed backend", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    chooseBackend.mockResolvedValue({
      backendId: "codex",
      reason: "every backend is over the ceiling",
      routed: true,
      headroom: plan("codex", 5),
    });

    const outcome = await spawn({ backendId: undefined });
    expect(outcome).toMatchObject({ ok: false });
    expect(getBackendHeadroom).not.toHaveBeenCalled();
  });

  it("allows a spawn at exactly the floor", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    getBackendHeadroom.mockResolvedValue(plan("codex", 25));

    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true, backendId: "codex" });
    if (outcome.ok) await settled(outcome.agentId);
    expect(run).toHaveBeenCalledOnce();
  });

  it("allows a spawn above the floor", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    getBackendHeadroom.mockResolvedValue(plan("codex", 80));
    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("allows a spawn on an unmeasured backend", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("refuses a backend flagged unavailable even without a plan reading", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    getBackendHeadroom.mockResolvedValue({
      ...unmeasured("codex", "codex"),
      limiting: { label: "breaker open 5m — auth", percent: 100 },
      unavailable: "breaker open 5m — auth",
    });
    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("unavailable");
  });

  it("force: true bypasses the guard", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    getBackendHeadroom.mockResolvedValue(plan("codex", 3));

    const outcome = await spawn({ force: true });
    expect(outcome).toMatchObject({ ok: true });
    expect(getBackendHeadroom).not.toHaveBeenCalled();
    if (outcome.ok) await settled(outcome.agentId);
    expect(run).toHaveBeenCalledOnce();
  });

  it("refuses a spawn pinned to an open breaker, saying what closes it and how to override", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    openBreaker.mockReturnValue({
      reason: "auth failure: 401 Unauthorized",
      until: Date.now() + 10 * 60_000,
      limit: false,
    });

    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("circuit breaker is open");
    expect(outcome.error).toContain("half-opens on its own");
    expect(outcome.error).toContain("force: true");
    expect(outcome.error).toContain("talon backends reset codex");
    expect(run).not.toHaveBeenCalled();
  });

  it("re-reads usage for a limit breaker and spawns once the limit has lifted", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    // Open on the first look; the fresh usage read (a lifted limit) closes it.
    openBreaker
      .mockReturnValueOnce({
        reason: "3 consecutive failures: You've hit your weekly limit",
        until: Date.now() + 24 * 60_000,
        limit: true,
      })
      .mockReturnValue(undefined);
    getBackendHeadroom.mockResolvedValue(plan("codex", 100));

    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true });
    expect(getBackendHeadroom).toHaveBeenCalledWith(
      "codex",
      "codex",
      expect.anything(),
      { force: true },
    );
    if (outcome.ok) await settled(outcome.agentId);
    expect(run).toHaveBeenCalledOnce();
  });

  it("a limit breaker that is still full names the usage re-check", async () => {
    await withBackend(vi.fn<OneShot>(async () => {}));
    openBreaker.mockReturnValue({
      reason: "You've hit your weekly limit",
      until: Date.now() + 24 * 60_000,
      limit: true,
    });
    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("plan-usage reading");
  });

  it("force: true spawns through an open breaker", async () => {
    const run = vi.fn<OneShot>(async () => {});
    await withBackend(run);
    openBreaker.mockReturnValue({
      reason: "still failing after cool-off: You've hit your weekly limit",
      until: Date.now() + 24 * 60_000,
      limit: true,
    });

    const outcome = await spawn({ force: true });
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) await settled(outcome.agentId);
    expect(run).toHaveBeenCalledOnce();
  });

  it("minHeadroomPct: 0 disables the guard", async () => {
    initAgents({ execute, caps: { minHeadroomPct: 0 } });
    await withBackend(vi.fn<OneShot>(async () => {}));
    getBackendHeadroom.mockResolvedValue(plan("codex", 3));

    const outcome = await spawn();
    expect(outcome).toMatchObject({ ok: true });
    expect(getBackendHeadroom).not.toHaveBeenCalled();
    if (outcome.ok) await settled(outcome.agentId);
  });

  it("honours a configured floor", async () => {
    initAgents({ execute, caps: { minHeadroomPct: 50 } });
    await withBackend(vi.fn<OneShot>(async () => {}));
    getBackendHeadroom.mockResolvedValue(plan("codex", 40));

    const outcome = await spawn();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("50% floor");
  });
});
