/**
 * Mid-turn steering (issue #1541, step 2).
 *
 * Covers:
 *   - Offering waiting same-scope messages at tool boundaries on steering-
 *     capable backends (`ChatBackend.supportsSteering`), removing them from
 *     the queue so they get no turn of their own.
 *   - Config switch `turns.steering` (default OFF) and fallback to waiting
 *     queue on non-steering backends (Codex, Kilo, OpenCode, Agy, Kimi).
 *   - Strict permission separation: operator vs guest messages are NEVER
 *     steered into a turn with a different scope (both directions), and
 *     pulling stops at the first incompatible item to preserve FIFO order.
 *   - No message lost, none answered twice across: final delivery call
 *     (`end_turn`), failed/timed-out turns (with vs without post-steer
 *     delivery), backend internal retries (second `run_started`), and `/stop`.
 *   - Background work (`cron`, `trigger`, `agent`, `pulse`) untouched.
 *   - Claude SDK `PostToolBatch` steering hook (injects `additionalContext`
 *     on non-terminator batches, never pulls on successful terminator, ignores
 *     subagent batches with `agent_id`).
 *   - `formatSteeringMessages` prompt contract.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatRunParams } from "../core/agent-runtime/capabilities.js";
import { composeBackend } from "../core/agent-runtime/capabilities.js";
import {
  clearBackends,
  registerBackend,
} from "../core/agent-runtime/backend-registry.js";
import { initGuestDmScope, isGuestTurn } from "../core/mcp-hub/guest-scope.js";
import { taskTable } from "../core/tasks/index.js";
import type { ExecuteParams, TurnInputMessage } from "../core/types.js";
import { Weaver, resolveSteering } from "../core/weaver/index.js";
import { formatSteeringMessages } from "../backend/runtime/prompt/prompt-format.js";
import { stubBackend, stubResolveActiveModel } from "./helpers/stub-backend.js";

const ADMIN = 1001;
const GUEST_A = 2001;
const GUEST_B = 2002;
const GROUP = "-1007771234";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeParams(overrides: Partial<ExecuteParams> = {}): ExecuteParams {
  return {
    chatId: overrides.chatId ?? GROUP,
    numericChatId: overrides.numericChatId ?? -1007771234,
    prompt: overrides.prompt ?? "hi",
    senderName: overrides.senderName ?? "Op",
    senderHandle: overrides.senderHandle,
    senderKeys: overrides.senderKeys ?? [String(ADMIN)],
    isGroup: overrides.isGroup ?? true,
    messageId: overrides.messageId,
    messages: overrides.messages,
    receivedAt: overrides.receivedAt,
    source: overrides.source ?? "message",
    modelOverride: overrides.modelOverride,
    onEvent: overrides.onEvent,
  };
}

beforeEach(() => {
  initGuestDmScope(undefined, ADMIN);
  clearBackends();
  registerBackend({
    id: "claude",
    label: "Claude",
    guestToolScope: "enforced",
    init: async () => ({ backend: stubBackend() }),
  });
});

describe("Weaver mid-turn steering", () => {
  it("offers waiting same-scope messages at a tool boundary and gives them no separate turn", async () => {
    const toolBoundary = deferred();
    const steeredBatches: Array<readonly TurnInputMessage[]> = [];
    let turnCount = 0;

    const backend = composeBackend({
      id: "claude",
      label: "SteeringStub",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          turnCount++;
          yield { type: "run_started" };
          await toolBoundary.promise;
          const steered = params.takeSteeringMessages?.();
          if (steered) steeredBatches.push(steered);
          yield { type: "assistant_message", text: "handled with correction" };
          yield {
            type: "completed",
            result: {
              text: "handled with correction",
              durationMs: 1,
              usage: {
                inputTokens: 10,
                outputTokens: 5,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const p1 = weaver.runTurn(
      makeParams({
        chatId: "steer-happy",
        prompt: "check prod",
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 101,
      }),
    );

    await vi.waitFor(() => expect(turnCount).toBe(1));

    const p2 = weaver.runTurn(
      makeParams({
        chatId: "steer-happy",
        prompt: '[Replying to Ada: "check prod"]\nActually check staging',
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 102,
      }),
    );

    toolBoundary.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    // Only ONE turn ran; M2 was steered in and got no turn of its own.
    expect(turnCount).toBe(1);
    expect(steeredBatches).toHaveLength(1);
    expect(steeredBatches[0]).toEqual([
      expect.objectContaining({
        text: '[Replying to Ada: "check prod"]\nActually check staging',
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 102,
      }),
    ]);
    expect(r1.text).toBe("handled with correction");
    expect(r2.text).toBe("handled with correction");
    expect(weaver.loom.get("steer-happy")?.busy).toBe(false);
  });

  it("keeps today's queue when steering is OFF (default) or backend does not support steering", async () => {
    for (const { steering, supportsSteering, chatId } of [
      { steering: false, supportsSteering: true, chatId: "steer-off" },
      { steering: true, supportsSteering: false, chatId: "steer-unsupported" },
    ]) {
      const gate = deferred();
      const sawCallback: boolean[] = [];
      let runs = 0;

      const backend = composeBackend({
        id: "claude",
        label: "Stub",
        chat: {
          ...(supportsSteering ? { supportsSteering: true } : {}),
          async *runChatTurn(params) {
            runs++;
            sawCallback.push(params.takeSteeringMessages !== undefined);
            yield { type: "run_started" };
            if (runs === 1) await gate.promise;
            yield {
              type: "completed",
              result: {
                text: `turn-${runs}`,
                durationMs: 1,
                usage: {
                  inputTokens: 1,
                  outputTokens: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
              },
            };
          },
        },
      });

      const weaver = new Weaver({
        getBackend: () => backend,
        resolveActiveModel: stubResolveActiveModel(),
        context: {
          acquire: vi.fn(),
          release: vi.fn(),
          getMessageCount: () => 0,
        },
        sendTyping: vi.fn(async () => {}),
        steering,
      });

      const p1 = weaver.runTurn(makeParams({ chatId, prompt: "first" }));
      await vi.waitFor(() => expect(runs).toBe(1));
      const p2 = weaver.runTurn(makeParams({ chatId, prompt: "second" }));

      gate.resolve();
      await Promise.all([p1, p2]);

      expect(runs).toBe(2);
      expect(sawCallback).toEqual([false, false]);
    }
  });

  it("never steers a guest message into an operator turn or an operator message into a guest turn", async () => {
    const gate1 = deferred();
    const gate2 = deferred();
    const turns: Array<{
      guest: boolean;
      prompt: string;
      steered: readonly TurnInputMessage[] | undefined;
    }> = [];

    const backend = composeBackend({
      id: "claude",
      label: "ScopeSteer",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          const guest = isGuestTurn(params.chatId);
          const idx = turns.length;
          yield { type: "run_started" };
          if (idx === 0) await gate1.promise;
          if (idx === 1) await gate2.promise;
          const steered = params.takeSteeringMessages?.();
          turns.push({ guest, prompt: params.text, steered });
          yield {
            type: "completed",
            result: {
              text: `turn-${idx}`,
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    // Turn 1: Operator running.
    const pOp1 = weaver.runTurn(
      makeParams({
        chatId: "steer-scope",
        prompt: "op work",
        senderKeys: [String(ADMIN)],
        messageId: 1,
      }),
    );
    await vi.waitFor(() =>
      expect(weaver.loom.get("steer-scope")?.inFlightCount).toBe(1),
    );

    // Guest A arrives while Operator is running, followed by Op2 behind Guest A.
    const pGuestA = weaver.runTurn(
      makeParams({
        chatId: "steer-scope",
        prompt: "guest question",
        senderName: "Alice",
        senderKeys: [String(GUEST_A)],
        messageId: 2,
      }),
    );
    const pOp2 = weaver.runTurn(
      makeParams({
        chatId: "steer-scope",
        prompt: "op follow-up",
        senderKeys: [String(ADMIN)],
        messageId: 3,
      }),
    );

    // Tool boundary in Turn 1 (Operator): MUST refuse Guest A and NOT jump over it for Op2.
    gate1.resolve();
    await pOp1;

    // Now Turn 2 (Guest A) is running; Guest B arrives — same guest scope,
    // wait: Op2 is ALREADY ahead of Guest B in FIFO! So Turn 2 MUST stop at Op2
    // and NOT steer Op2 into Guest A's turn!
    gate2.resolve();
    await Promise.all([pGuestA, pOp2]);

    expect(turns).toHaveLength(3);
    expect(turns[0].guest).toBe(false);
    expect(turns[0].steered).toBeUndefined();
    expect(turns[1].guest).toBe(true);
    expect(turns[1].steered).toBeUndefined();
    expect(turns[2].guest).toBe(false);
    expect(turns[2].prompt).toBe("op follow-up");
  });

  it("steers a second guest message into a running guest turn (same scope)", async () => {
    const gate = deferred();
    let steeredInGuestTurn: readonly TurnInputMessage[] | undefined;
    let guestFlag = false;
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "GuestSteer",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          runs++;
          guestFlag = isGuestTurn(params.chatId);
          yield { type: "run_started" };
          await gate.promise;
          steeredInGuestTurn = params.takeSteeringMessages?.();
          yield {
            type: "completed",
            result: {
              text: "ok",
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const pA = weaver.runTurn(
      makeParams({
        chatId: "guest-same-scope",
        prompt: "hi from alice",
        senderName: "Alice",
        senderKeys: [String(GUEST_A)],
        messageId: 10,
      }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));

    const pB = weaver.runTurn(
      makeParams({
        chatId: "guest-same-scope",
        prompt: "and from bob",
        senderName: "Bob",
        senderKeys: [String(GUEST_B)],
        messageId: 11,
      }),
    );

    gate.resolve();
    await Promise.all([pA, pB]);

    expect(runs).toBe(1);
    expect(guestFlag).toBe(true);
    expect(steeredInGuestTurn?.map((m) => m.senderName)).toEqual(["Bob"]);
  });

  it("re-queues an un-delivered steered message when the host turn fails or times out (no message lost)", async () => {
    const gate = deferred();
    const seenPrompts: string[] = [];
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "FailAfterSteer",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          runs++;
          seenPrompts.push(params.text);
          yield { type: "run_started" };
          if (runs === 1) {
            await gate.promise;
            // Steer M2 in at tool boundary, then crash BEFORE any delivery!
            const steered = params.takeSteeringMessages?.();
            expect(steered).toHaveLength(1);
            throw new Error("provider 500 timeout");
          }
          yield { type: "assistant_message", text: "answered m2 cleanly" };
          yield {
            type: "completed",
            result: {
              text: "answered m2 cleanly",
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
      batchWaiting: false,
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "requeue-fail", prompt: "m1", messageId: 1 }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));

    const p2 = weaver.runTurn(
      makeParams({ chatId: "requeue-fail", prompt: "m2", messageId: 2 }),
    );

    gate.resolve();

    // M1 failed truthfully; M2 was re-queued and ran as Turn 2!
    await expect(p1).rejects.toThrow("provider 500 timeout");
    const r2 = await p2;
    expect(r2.text).toBe("answered m2 cleanly");
    expect(runs).toBe(2);
    expect(seenPrompts).toEqual(["m1", "m2"]);
    expect(weaver.loom.get("requeue-fail")?.busy).toBe(false);
  });

  it("does NOT re-queue a steered message if delivery already succeeded after steering (none answered twice)", async () => {
    const gate = deferred();
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "FailAfterPostSteerDelivery",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          runs++;
          yield { type: "run_started" };
          await gate.promise;
          const steered = params.takeSteeringMessages?.();
          expect(steered).toHaveLength(1);
          // Model delivered a message AFTER seeing M2, then the stream errored.
          yield { type: "assistant_message", text: "got m2, replying now" };
          throw new Error("late stream error");
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "no-double", prompt: "m1", messageId: 1 }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));
    const p2 = weaver.runTurn(
      makeParams({ chatId: "no-double", prompt: "m2", messageId: 2 }),
    );

    gate.resolve();
    await expect(p1).rejects.toThrow("late stream error");
    // Steered M2 already saw an outbound delivery — it resolves cleanly (no
    // rejection) so frontend catch-and-retry loops cannot re-run and answer it
    // twice or post a duplicate error bubble.
    await expect(p2).resolves.toMatchObject({ text: "" });
    // Must NOT have started a second turn for M2.
    expect(runs).toBe(1);
    expect(weaver.loom.get("no-double")?.busy).toBe(false);
  });

  it("re-queues un-delivered steered messages if the backend internally retries (second run_started)", async () => {
    const gate = deferred();
    let outerRuns = 0;

    const backend = composeBackend({
      id: "claude",
      label: "InternalRetry",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params) {
          outerRuns++;
          yield { type: "run_started" };
          if (outerRuns === 1) {
            await gate.promise;
            const steered = params.takeSteeringMessages?.();
            expect(steered).toHaveLength(1);
            // Simulate internal model-fallback retry starting fresh with M1 only.
            yield { type: "run_started" };
            yield { type: "assistant_message", text: "retried m1" };
          } else {
            yield {
              type: "assistant_message",
              text: `turn-${outerRuns}:${params.text}`,
            };
          }
          yield {
            type: "completed",
            result: {
              text:
                outerRuns === 1
                  ? "retried m1"
                  : `turn-${outerRuns}:${params.text}`,
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "retry-requeue", prompt: "m1" }),
    );
    await vi.waitFor(() => expect(outerRuns).toBe(1));
    const p2 = weaver.runTurn(
      makeParams({ chatId: "retry-requeue", prompt: "m2" }),
    );

    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.text).toBe("retried m1");
    expect(r2.text).toBe("turn-2:m2");
    expect(outerRuns).toBe(2);
  });

  it("/stop after steering aborts without re-queueing the steered message", async () => {
    const steerGate = deferred();
    const finishGate = deferred();
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "StopAfterSteer",
      chat: {
        supportsSteering: true,
        interruptChatTurn: async () => {
          finishGate.resolve();
          return true;
        },
        async *runChatTurn(params) {
          runs++;
          yield { type: "run_started" };
          await steerGate.promise;
          const steered = params.takeSteeringMessages?.();
          expect(steered).toHaveLength(1);
          await finishGate.promise;
          throw new Error("aborted");
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "stop-steered", prompt: "m1" }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));
    const p2 = weaver.runTurn(
      makeParams({ chatId: "stop-steered", prompt: "m2" }),
    );

    steerGate.resolve();
    await new Promise((r) => setTimeout(r, 10));

    taskTable.killChatTurns("stop-steered");

    await expect(p1).rejects.toThrow("Turn stopped by user");
    await expect(p2).rejects.toThrow("Turn stopped by user");
    expect(runs).toBe(1);
    expect(weaver.loom.get("stop-steered")?.busy).toBe(false);
  });

  it("/stop before a tool boundary prevents steering from claiming queued messages", async () => {
    const toolGate = deferred();
    let steered: readonly TurnInputMessage[] | undefined;
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "StopBeforeSteer",
      chat: {
        supportsSteering: true,
        interruptChatTurn: async () => {
          toolGate.resolve();
          return true;
        },
        async *runChatTurn(params) {
          runs++;
          yield { type: "run_started" };
          await toolGate.promise;
          steered = params.takeSteeringMessages?.();
          yield {
            type: "completed",
            result: {
              text: "stopped cleanly",
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "stop-before-steer", prompt: "m1" }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));
    const p2 = weaver.runTurn(
      makeParams({ chatId: "stop-before-steer", prompt: "m2" }),
    );

    taskTable.killChatTurns("stop-before-steer");
    await Promise.all([p1, p2]);

    expect(steered).toBeUndefined();
    expect(runs).toBe(1);
    expect(weaver.loom.get("stop-before-steer")?.busy).toBe(false);
  });

  it("never steers background work (cron, trigger, agent) into a user turn or vice versa", async () => {
    const gate = deferred();
    const sawSteer: Array<{ source: string; steered: unknown }> = [];
    let runs = 0;

    const backend = composeBackend({
      id: "claude",
      label: "BgSteer",
      chat: {
        supportsSteering: true,
        async *runChatTurn(params: ChatRunParams) {
          runs++;
          yield { type: "run_started" };
          if (runs === 1) await gate.promise;
          const steered = params.takeSteeringMessages?.();
          sawSteer.push({ source: params.text, steered });
          yield {
            type: "completed",
            result: {
              text: params.text,
              durationMs: 1,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          };
        },
      },
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      steering: true,
    });

    const pUser = weaver.runTurn(
      makeParams({ chatId: "bg-steer", prompt: "user-msg", source: "message" }),
    );
    await vi.waitFor(() => expect(runs).toBe(1));

    const pCron = weaver.runTurn(
      makeParams({ chatId: "bg-steer", prompt: "cron-msg", source: "cron" }),
    );
    const pTrig = weaver.runTurn(
      makeParams({
        chatId: "bg-steer",
        prompt: "trigger-msg",
        source: "trigger",
      }),
    );

    gate.resolve();
    await Promise.all([pUser, pCron, pTrig]);

    expect(runs).toBe(3);
    expect(sawSteer.map((s) => s.steered)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("Claude SDK PostToolBatch steering hook", () => {
  it("injects additionalContext on a non-terminator batch, skips on successful terminator, and ignores subagent batches", async () => {
    vi.resetModules();
    vi.doMock("../storage/sessions.js", () => ({
      getSession: () => ({ sessionId: null, turns: 0 }),
    }));
    vi.doMock("../storage/chat-settings.js", () => ({
      getChatSettings: () => ({}),
    }));
    vi.doMock("../core/plugin/index.js", () => ({
      getPluginMcpServers: () => ({}),
    }));
    vi.doMock("../backend/claude-sdk/state.js", () => ({
      getConfig: () => ({
        model: "claude-sonnet-4-6",
        frontend: "telegram",
        systemPrompt: "test",
        workspace: "/tmp/ws",
      }),
      getBridgePort: () => 19876,
    }));

    const { buildSdkOptions } =
      await import("../backend/claude-sdk/options.js");
    const pull = vi.fn(() => "[New message...] [Ada] [msg_id:99]: stop prod");
    const { options } = buildSdkOptions(
      "chat-steer-hook",
      undefined,
      undefined,
      undefined,
      undefined,
      pull,
    );

    const postBatch = options.hooks!.PostToolBatch![0]!.hooks[0] as unknown as (
      input: unknown,
      id?: string,
      ctx?: { signal: AbortSignal },
    ) => Promise<{
      continue?: boolean;
      stopReason?: string;
      hookSpecificOutput?: {
        hookEventName: string;
        additionalContext?: string;
      };
    }>;

    // 1. Subagent sidechain (agent_id set): MUST NOT steal steering messages.
    const subRes = await postBatch(
      {
        hook_event_name: "PostToolBatch",
        agent_id: "subagent-1",
        tool_calls: [
          { tool_name: "Bash", tool_input: {}, tool_use_id: "tu_sub" },
        ],
      },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(subRes.continue).toBe(true);
    expect(subRes.hookSpecificOutput).toBeUndefined();
    expect(pull).not.toHaveBeenCalled();

    // 2. Successful final delivery call (`end_turn`): MUST terminate WITHOUT pulling!
    const endRes = await postBatch(
      {
        hook_event_name: "PostToolBatch",
        tool_calls: [
          {
            tool_name: "mcp__telegram-tools__end_turn",
            tool_input: { text: "done" },
            tool_use_id: "tu_end",
          },
        ],
      },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(endRes.continue).toBe(false);
    expect(pull).not.toHaveBeenCalled();

    // 3. Normal non-terminator tool batch (`Bash`): pulls and injects additionalContext.
    const bashRes = await postBatch(
      {
        hook_event_name: "PostToolBatch",
        tool_calls: [
          { tool_name: "Bash", tool_input: {}, tool_use_id: "tu_1" },
        ],
      },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(pull).toHaveBeenCalledTimes(1);
    expect(bashRes).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PostToolBatch",
        additionalContext: "[New message...] [Ada] [msg_id:99]: stop prod",
      },
    });

    // 4. Failed `end_turn` (PostToolUseFailure + PostToolBatch): loop stays alive
    //    AND steering IS allowed on the preserved loop so the retry sees new input.
    const postFail = options.hooks!.PostToolUseFailure![0]!
      .hooks[0] as unknown as (
      input: unknown,
      id?: string,
      ctx?: { signal: AbortSignal },
    ) => Promise<{ continue?: boolean }>;
    await postFail(
      {
        hook_event_name: "PostToolUseFailure",
        tool_name: "mcp__telegram-tools__end_turn",
        tool_input: { text: "too long" },
        tool_use_id: "tu_fail_end",
        error: "message too long",
        is_interrupt: false,
      },
      undefined,
      { signal: new AbortController().signal },
    );
    const failedEndRes = await postBatch(
      {
        hook_event_name: "PostToolBatch",
        tool_calls: [
          {
            tool_name: "mcp__telegram-tools__end_turn",
            tool_input: { text: "too long" },
            tool_use_id: "tu_fail_end",
          },
        ],
      },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(pull).toHaveBeenCalledTimes(2);
    expect(failedEndRes).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PostToolBatch",
        additionalContext: "[New message...] [Ada] [msg_id:99]: stop prod",
      },
    });
  });
});

describe("formatSteeringMessages & config", () => {
  it("marks single and multiple mid-turn messages with sender, handle, id and reply context", () => {
    const single = formatSteeringMessages({
      isGroup: true,
      omitTimeTag: true,
      messages: [
        {
          text: '[Replying to Bob: "check prod"]\nUse staging instead',
          senderName: "Ada",
          senderHandle: "ada",
          messageId: 401,
        },
      ],
    });
    expect(single).toContain("New message arrived while you were working");
    expect(single).toContain(
      '[Ada (@ada)] [msg_id:401]: [Replying to Bob: "check prod"]\nUse staging instead',
    );

    const multi = formatSteeringMessages({
      isGroup: false,
      omitTimeTag: true,
      messages: [
        { text: "first", senderName: "Ada", messageId: 10 },
        { text: "second", senderName: "Ada", messageId: 11 },
      ],
    });
    expect(multi).toContain("2 new messages arrived while you were working");
    expect(multi.indexOf("[Ada] [msg_id:10]: first")).toBeLessThan(
      multi.indexOf("[Ada] [msg_id:11]: second"),
    );
  });

  it("resolveSteering defaults to false and honours explicit true", () => {
    expect(resolveSteering({})).toBe(false);
    expect(resolveSteering({ turns: {} })).toBe(false);
    expect(resolveSteering({ turns: { steering: false } })).toBe(false);
    expect(resolveSteering({ turns: { steering: true } })).toBe(true);
  });
});
