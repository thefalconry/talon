/**
 * Waiting-message batching (issue #1541, step 1).
 *
 * Covers:
 *   - Coalescing waiting same-scope user messages on turn start in order,
 *     preserving each message's sender, handle, message id, timestamp and
 *     reply context.
 *   - Strict permission separation: operator vs guest messages are NEVER
 *     merged into one turn (neither in Weaver's queue nor in Telegram/Discord
 *     500ms debounces), and coalescing stops at the first scope boundary to
 *     preserve FIFO order.
 *   - No message lost, none answered twice across success, error/timeout,
 *     killed-while-queued and `/stop`.
 *   - Background work (`cron`, `trigger`, `agent`, `pulse`) stays isolated.
 *   - Config switch `turns.batchWaiting` (default true, opt-out false).
 *   - Static seam check: every backend `formatUserPrompt` call site forwards
 *     `messages` and `scopeNotice`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatRunParams } from "../core/agent-runtime/capabilities.js";
import { composeBackend } from "../core/agent-runtime/capabilities.js";
import {
  clearBackends,
  registerBackend,
} from "../core/agent-runtime/backend-registry.js";
import {
  GUEST_SCOPE_NOTICE,
  initGuestDmScope,
  isGuestTurn,
} from "../core/mcp-hub/guest-scope.js";
import { taskTable } from "../core/tasks/index.js";
import type { ExecuteParams } from "../core/types.js";
import { Weaver, resolveBatchWaiting } from "../core/weaver/index.js";
import {
  canCoalesceWith,
  verifyBatchScope,
  type QueuedTurnEntry,
} from "../core/weaver/queue/waiting-batch.js";
import { formatUserPrompt } from "../backend/runtime/prompt/prompt-format.js";
import { splitTelegramBatchByScope } from "../frontend/telegram/handlers/queue.js";
import { splitDiscordBatchByScope } from "../frontend/discord/handlers/queue.js";
import { shouldHandleInGroup } from "../frontend/telegram/handlers/access.js";
import { stubBackend, stubResolveActiveModel } from "./helpers/stub-backend.js";

const ADMIN = 1001;
const GUEST_A = 2001;
const GUEST_B = 2002;
const GROUP = "-1005551234";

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
    numericChatId: overrides.numericChatId ?? -1005551234,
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

function recordingBackend(
  onTurn: (
    params: ChatRunParams,
    guestActive: boolean,
  ) => Promise<{ text?: string; deliver?: string }> | { text?: string },
  opts?: { interrupt?: (chatId: string) => Promise<boolean> },
) {
  const calls: Array<{ params: ChatRunParams; guest: boolean }> = [];
  const backend = composeBackend({
    id: "claude",
    label: "Test",
    chat: {
      async *runChatTurn(params) {
        const guest = isGuestTurn(params.chatId);
        calls.push({ params, guest });
        yield { type: "run_started" };
        const res = await onTurn(params, guest);
        if ("deliver" in res && res.deliver) {
          yield { type: "assistant_message", text: res.deliver };
        }
        yield {
          type: "completed",
          result: {
            text: res.text ?? "ok",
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
      ...(opts?.interrupt ? { interruptChatTurn: opts.interrupt } : {}),
    },
  });
  return { backend, calls };
}

beforeEach(() => {
  initGuestDmScope(undefined, ADMIN, ["discord:admin1"]);
  clearBackends();
  registerBackend({
    id: "claude",
    label: "Claude",
    guestToolScope: "enforced",
    init: async () => ({ backend: stubBackend() }),
  });
});

describe("Weaver waiting-message batching", () => {
  it("coalesces all waiting same-scope messages in order with sender, id and reply context", async () => {
    const turn1Gate = deferred();
    const { backend, calls } = recordingBackend(async () => {
      if (calls.length === 1) await turn1Gate.promise;
      return {
        text: `handled:${calls.length}`,
        deliver: `reply:${calls.length}`,
      };
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const delivered: string[] = [];
    const sink = (label: string) => (ev: { type: string; text?: string }) => {
      if (ev.type === "assistant_message" && ev.text) {
        delivered.push(`${label}:${ev.text}`);
      }
    };

    const p1 = weaver.runTurn(
      makeParams({
        chatId: "batch-order",
        prompt: "initial request",
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 10,
        receivedAt: 1_700_000_000_000,
        onEvent: sink("m1"),
      }),
    );

    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const p2 = weaver.runTurn(
      makeParams({
        chatId: "batch-order",
        prompt: '[Replying to Bob: "deploy prod"]\nWait check staging instead',
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 11,
        receivedAt: 1_700_000_005_000,
        onEvent: sink("m2"),
      }),
    );
    const p3 = weaver.runTurn(
      makeParams({
        chatId: "batch-order",
        prompt: "And ignore the old logs",
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 12,
        receivedAt: 1_700_000_010_000,
        onEvent: sink("m3"),
      }),
    );

    turn1Gate.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    // Turn 1 ran alone; M2 + M3 ran as ONE coalesced turn.
    expect(calls).toHaveLength(2);
    expect(calls[0].params.messages).toBeUndefined();
    expect(calls[1].params.messages).toEqual([
      {
        text: '[Replying to Bob: "deploy prod"]\nWait check staging instead',
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 11,
        receivedAt: 1_700_000_005_000,
      },
      {
        text: "And ignore the old logs",
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 12,
        receivedAt: 1_700_000_010_000,
      },
    ]);
    // Both waiting callers settled with the turn result.
    expect(r1.text).toBe("handled:1");
    expect(r2.text).toBe("handled:2");
    expect(r3.text).toBe("handled:2");
    // Only ONE onEvent sink drove delivery for the coalesced batch (newest message).
    expect(delivered).toEqual(["m1:reply:1", "m3:reply:2"]);
  });

  it("respects batchWaiting: false — runs strictly one turn per waiting message", async () => {
    const gate = deferred();
    const { backend, calls } = recordingBackend(async () => {
      if (calls.length === 1) await gate.promise;
      return { text: `t${calls.length}` };
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
      batchWaiting: false,
    });

    const p1 = weaver.runTurn(makeParams({ chatId: "no-batch", prompt: "m1" }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const p2 = weaver.runTurn(makeParams({ chatId: "no-batch", prompt: "m2" }));
    const p3 = weaver.runTurn(makeParams({ chatId: "no-batch", prompt: "m3" }));

    gate.resolve();
    await Promise.all([p1, p2, p3]);
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.params.text)).toEqual(["m1", "m2", "m3"]);
  });

  it("never merges operator and guest messages, preserving strict FIFO order", async () => {
    const gate = deferred();
    const { backend, calls } = recordingBackend(async () => {
      if (calls.length === 1) await gate.promise;
      return { text: `t${calls.length}` };
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const p1 = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "turn1",
        senderKeys: [String(ADMIN)],
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // Queue while turn 1 runs: [Op1, Op2, GuestA, GuestB, Op3]
    const pOp1 = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "op1",
        senderName: "Admin",
        senderKeys: [String(ADMIN)],
        messageId: 21,
      }),
    );
    const pOp2 = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "op2",
        senderName: "Admin",
        senderKeys: [String(ADMIN)],
        messageId: 22,
      }),
    );
    const pGuestA = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "guest A",
        senderName: "Alice",
        senderKeys: [String(GUEST_A)],
        messageId: 23,
      }),
    );
    const pGuestB = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "guest B",
        senderName: "Bob",
        senderKeys: [String(GUEST_B)],
        messageId: 24,
      }),
    );
    const pOp3 = weaver.runTurn(
      makeParams({
        chatId: "scope-sep",
        prompt: "op3",
        senderName: "Admin",
        senderKeys: [String(ADMIN)],
        messageId: 25,
      }),
    );

    gate.resolve();
    await Promise.all([p1, pOp1, pOp2, pGuestA, pGuestB, pOp3]);

    // Expect 4 turns total:
    //   1. turn1 (operator)
    //   2. [op1, op2] (operator — stops before GuestA!)
    //   3. [guest A, guest B] (guest — same guest scope, stops before Op3!)
    //   4. op3 (operator — runs last in FIFO order!)
    expect(calls).toHaveLength(4);

    expect(calls[1].guest).toBe(false);
    expect(calls[1].params.messages?.map((m) => m.messageId)).toEqual([21, 22]);
    expect(calls[1].params.scopeNotice).toBeUndefined();

    expect(calls[2].guest).toBe(true);
    expect(calls[2].params.messages?.map((m) => m.senderName)).toEqual([
      "Alice",
      "Bob",
    ]);
    expect(calls[2].params.messages?.map((m) => m.messageId)).toEqual([23, 24]);
    expect(calls[2].params.scopeNotice).toBe(GUEST_SCOPE_NOTICE);

    expect(calls[3].guest).toBe(false);
    expect(calls[3].params.text).toBe("op3");
    expect(calls[3].params.messages).toBeUndefined();
  });

  it("never merges background work (cron, trigger, agent, pulse) with user messages or each other", async () => {
    const gate = deferred();
    const { backend, calls } = recordingBackend(async () => {
      if (calls.length === 1) await gate.promise;
      return { text: "ok" };
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const p1 = weaver.runTurn(makeParams({ chatId: "bg-iso", prompt: "u1" }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const pU2 = weaver.runTurn(makeParams({ chatId: "bg-iso", prompt: "u2" }));
    const pCron = weaver.runTurn(
      makeParams({ chatId: "bg-iso", prompt: "cron job", source: "cron" }),
    );
    const pTrig = weaver.runTurn(
      makeParams({ chatId: "bg-iso", prompt: "trigger", source: "trigger" }),
    );
    const pAgent = weaver.runTurn(
      makeParams({ chatId: "bg-iso", prompt: "agent report", source: "agent" }),
    );
    const pU3 = weaver.runTurn(makeParams({ chatId: "bg-iso", prompt: "u3" }));

    gate.resolve();
    await Promise.all([p1, pU2, pCron, pTrig, pAgent, pU3]);

    expect(calls).toHaveLength(6);
    expect(calls.map((c) => c.params.text)).toEqual([
      "u1",
      "u2",
      "cron job",
      "trigger",
      "agent report",
      "u3",
    ]);
  });

  it("skips a killed waiting message without merging it or dropping neighbours", async () => {
    const gate = deferred();
    const { backend, calls } = recordingBackend(
      async () => {
        if (calls.length === 1) await gate.promise;
        return { text: `t${calls.length}` };
      },
      { interrupt: async () => true },
    );

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "skip-kill", prompt: "m1" }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const p2 = weaver.runTurn(
      makeParams({ chatId: "skip-kill", prompt: "m2", messageId: 2 }),
    );
    const p3 = weaver.runTurn(
      makeParams({ chatId: "skip-kill", prompt: "m3-kill-me", messageId: 3 }),
    );
    const p4 = weaver.runTurn(
      makeParams({ chatId: "skip-kill", prompt: "m4", messageId: 4 }),
    );

    const queued = taskTable
      .list()
      .filter((t) => t.chatId === "skip-kill" && t.state === "queued");
    expect(queued).toHaveLength(3);
    // Kill only the middle queued message (m3).
    expect(taskTable.kill(queued[1].id)).toEqual({ ok: true });

    gate.resolve();
    const [, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    expect(calls).toHaveLength(2);
    expect(calls[1].params.messages?.map((m) => m.messageId)).toEqual([2, 4]);
    expect(r2.text).toBe("t2");
    expect(r3.text).toContain("killed before it started");
    expect(r4.text).toBe("t2");
  });

  it("/stop clears all queued waiting messages so none start after the stopped turn", async () => {
    const gate = deferred();
    const interrupt = vi.fn(async () => {
      gate.resolve();
      return true;
    });
    const { backend, calls } = recordingBackend(
      async () => {
        await gate.promise;
        return { text: "partial" };
      },
      { interrupt },
    );

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const p1 = weaver.runTurn(makeParams({ chatId: "stop-all", prompt: "m1" }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const p2 = weaver.runTurn(makeParams({ chatId: "stop-all", prompt: "m2" }));
    const p3 = weaver.runTurn(makeParams({ chatId: "stop-all", prompt: "m3" }));

    const outcome = taskTable.killChatTurns("stop-all");
    expect(outcome).toEqual({ running: true, messages: 2, automatic: 0 });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toHaveLength(1);
    expect(r1.text).toBe("partial");
    expect(r2.text).toContain("killed before it started");
    expect(r3.text).toContain("killed before it started");
  });

  it("propagates errors to every caller in a coalesced batch and leaves the thread unwedged", async () => {
    const gate = deferred();
    let n = 0;
    const { backend, calls } = recordingBackend(async () => {
      n++;
      if (n === 1) await gate.promise;
      if (n === 2) throw new Error("upstream timeout");
      return { text: "recovered" };
    });

    const weaver = new Weaver({
      getBackend: () => backend,
      resolveActiveModel: stubResolveActiveModel(),
      context: { acquire: vi.fn(), release: vi.fn(), getMessageCount: () => 0 },
      sendTyping: vi.fn(async () => {}),
    });

    const p1 = weaver.runTurn(
      makeParams({ chatId: "err-batch", prompt: "m1" }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const p2 = weaver.runTurn(
      makeParams({ chatId: "err-batch", prompt: "m2" }),
    );
    const p3 = weaver.runTurn(
      makeParams({ chatId: "err-batch", prompt: "m3" }),
    );

    gate.resolve();
    await p1;
    await expect(p2).rejects.toThrow("upstream timeout");
    await expect(p3).rejects.toThrow("upstream timeout");

    // Thread is clean and accepts a fresh turn.
    const r4 = await weaver.runTurn(
      makeParams({ chatId: "err-batch", prompt: "m4" }),
    );
    expect(r4.text).toBe("recovered");
  });
});

describe("permission-separation helpers", () => {
  it("verifyBatchScope downgrades to guest if any entry disagrees", () => {
    const makeEntry = (senderKeys: string[]): QueuedTurnEntry =>
      ({ params: makeParams({ senderKeys }) }) as QueuedTurnEntry;

    expect(
      verifyBatchScope(
        [makeEntry([String(ADMIN)]), makeEntry([String(ADMIN)])],
        "operator",
      ),
    ).toBe("operator");
    expect(
      verifyBatchScope(
        [makeEntry([String(ADMIN)]), makeEntry([String(GUEST_A)])],
        "operator",
      ),
    ).toBe("guest");
    expect(
      canCoalesceWith(
        makeEntry([String(ADMIN)]),
        "operator",
        makeEntry([String(GUEST_A)]),
      ),
    ).toBe(false);
  });

  it("splitTelegramBatchByScope never merges operator and guest messages within 500ms", () => {
    const runs = splitTelegramBatchByScope(GROUP, [
      {
        prompt: "restart daemon",
        replyToId: 1,
        messageId: 1,
        senderName: "Admin",
        senderId: ADMIN,
        isGroup: true,
      },
      {
        prompt: "lol",
        replyToId: 2,
        messageId: 2,
        senderName: "Alice",
        senderId: GUEST_A,
        isGroup: true,
      },
      {
        prompt: "also hi",
        replyToId: 3,
        messageId: 3,
        senderName: "Bob",
        senderId: GUEST_B,
        isGroup: true,
      },
    ]);
    expect(runs).toHaveLength(2);
    expect(runs[0].scope).toBe("operator");
    expect(runs[0].messages.map((m) => m.messageId)).toEqual([1]);
    expect(runs[1].scope).toBe("guest");
    expect(runs[1].messages.map((m) => m.messageId)).toEqual([2, 3]);
  });

  it("splitDiscordBatchByScope never merges operator and guest messages within 500ms", () => {
    const base = {
      isGroup: true,
      channel: {} as never,
    };
    const runs = splitDiscordBatchByScope("discord_guild_1_2", [
      {
        ...base,
        prompt: "check host",
        replyToId: "100",
        messageId: "100",
        numericMessageId: 100,
        senderName: "Admin",
        senderId: "admin1",
      },
      {
        ...base,
        prompt: "hey bot",
        replyToId: "101",
        messageId: "101",
        numericMessageId: 101,
        senderName: "Guest",
        senderId: "guest1",
      },
    ]);
    expect(runs).toHaveLength(2);
    expect(runs[0].scope).toBe("operator");
    expect(runs[0].messages.map((m) => m.messageId)).toEqual(["100"]);
    expect(runs[1].scope).toBe("guest");
    expect(runs[1].messages.map((m) => m.messageId)).toEqual(["101"]);
  });

  it("group trigger gating still ignores un-addressed group messages", () => {
    const ctx = {
      chat: { id: -1001, type: "supergroup" },
      me: { id: 999, username: "talonbot" },
      message: { text: "just chatting between humans", message_id: 50 },
    } as never;
    expect(shouldHandleInGroup(ctx)).toBe(false);
  });

  it("resolveBatchWaiting defaults to true and honours false opt-out", () => {
    expect(resolveBatchWaiting({})).toBe(true);
    expect(resolveBatchWaiting({ turns: {} })).toBe(true);
    expect(resolveBatchWaiting({ turns: { batchWaiting: false } })).toBe(false);
  });
});

describe("formatUserPrompt / batched messages", () => {
  it("renders each waiting message in order with its own sender, handle, id and reply context", () => {
    const out = formatUserPrompt({
      text: "fallback",
      senderName: "Bob",
      isGroup: true,
      messageId: 202,
      omitTimeTag: true,
      scopeNotice: GUEST_SCOPE_NOTICE,
      retrievedMemory: "#1 [fact] staging uses port 8080",
      messages: [
        {
          text: '[Replying to Carol: "prod?"]\nNo, check staging',
          senderName: "Alice",
          senderHandle: "alice",
          messageId: 201,
        },
        {
          text: "Second message here",
          senderName: "Bob",
          senderHandle: "bob",
          messageId: 202,
        },
      ],
    });
    expect(out.startsWith(`${GUEST_SCOPE_NOTICE}\n\n`)).toBe(true);
    expect(out).toContain(
      "[2 waiting messages in this chat — handle them in order]",
    );
    expect(out).toContain(
      '[Alice (@alice)] [msg_id:201]: [Replying to Carol: "prod?"]\nNo, check staging',
    );
    expect(out).toContain("[Bob (@bob)] [msg_id:202]: Second message here");
    expect(out.indexOf("msg_id:201")).toBeLessThan(out.indexOf("msg_id:202"));
    expect(out).toContain("#1 [fact] staging uses port 8080");
  });

  it("keeps single-message output byte-identical when messages is absent", () => {
    expect(
      formatUserPrompt({
        text: "hello",
        senderName: "Ada",
        isGroup: false,
        messageId: 42,
        omitTimeTag: true,
      }),
    ).toBe("[msg_id:42] hello");
  });

  it("every backend formatUserPrompt call site forwards messages and scopeNotice", () => {
    const root = join(__dirname, "..", "backend");
    const checked: string[] = [];
    const walk = function* (dir: string): Generator<string> {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.name.endsWith(".ts")) yield full;
      }
    };
    for (const file of walk(root)) {
      const source = readFileSync(file, "utf-8");
      let at = source.indexOf("formatUserPrompt({");
      while (at !== -1) {
        checked.push(file);
        const start = source.indexOf("{", at);
        let depth = 0;
        let end = start;
        for (let i = start; i < source.length; i++) {
          if (source[i] === "{") depth++;
          else if (source[i] === "}" && --depth === 0) {
            end = i + 1;
            break;
          }
        }
        const literal = source.slice(start, end);
        expect(literal).toContain("messages");
        expect(literal).toContain("scopeNotice");
        at = source.indexOf("formatUserPrompt({", at + 1);
      }
    }
    expect(checked).toHaveLength(6);
  });
});
