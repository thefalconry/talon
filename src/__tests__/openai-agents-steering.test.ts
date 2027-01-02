/**
 * End-to-end OpenAI Agents mid-turn steering test.
 *
 * Drives the REAL `@openai/agents` `run()` loop through `driveAgentRun` with
 * a scripted fake `Model` and verifies:
 *   1. When a non-terminating tool (`Read`) finishes and a waiting message is
 *      returned by `takeSteeringMessages()`, `RunState.addInput()` injects it
 *      into the VERY NEXT model call's input — marked as a new message with
 *      sender and `msg_id` — and persists it into the chat's `MemorySession`.
 *   2. When the model calls a final delivery tool (`end_turn`), steering is
 *      NEVER pulled — waiting messages remain untouched for their own turn.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, ModelRequest } from "@openai/agents";
import type { TurnInputMessage } from "../core/types.js";

vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

vi.mock("../backend/openai-agents/builtins.js", async () => {
  const { tool: mkTool } = await import("@openai/agents");
  const { z: zod } = await import("zod");
  const make = (name: string) =>
    mkTool({
      name,
      description: name,
      parameters: zod.object({
        text: zod.string().nullable(),
        end_turn: zod.boolean().nullable(),
      }),
      execute: async () => `${name} ok`,
    });
  return {
    OPENAI_AGENTS_BUILTIN_TOOLS: [make("end_turn"), make("Read")],
  };
});

const { driveAgentRun } =
  await import("../backend/openai-agents/handler/message.js");
const { getOrCreateSession, clearChatSession } =
  await import("../backend/openai-agents/state.js");
const { createStreamState } = await import("../backend/runtime/index.js");

type Step = { name: string; args: Record<string, unknown> } | { text: string };

function scriptedModel(steps: Step[]): Model & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  let i = 0;
  const outputFor = (n: number) => {
    const step = steps[n];
    if (!step) throw new Error(`fake model called too often (call ${n + 1})`);
    if ("text" in step) {
      return [
        {
          type: "message",
          id: `msg_${n}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: step.text }],
        },
      ];
    }
    return [
      {
        type: "function_call",
        id: `fc_${n}`,
        callId: `call_${n}`,
        name: step.name,
        status: "completed",
        arguments: JSON.stringify({ text: null, end_turn: null, ...step.args }),
      },
    ];
  };
  const usage = {
    requests: 1,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
  };

  return {
    calls,
    async getResponse(req: ModelRequest) {
      calls.push(req);
      const n = i++;
      return { usage, output: outputFor(n), responseId: `resp_${n}` } as never;
    },
    async *getStreamedResponse(req: ModelRequest) {
      calls.push(req);
      const n = i++;
      yield {
        type: "response_done",
        response: { id: `resp_${n}`, usage, output: outputFor(n) },
      } as never;
    },
  };
}

const emptyBundle = { servers: [], failed: [], close: async () => {} };

beforeEach(() => {
  clearChatSession("oa-steer-chat");
  clearChatSession("oa-end-turn-chat");
  clearChatSession("oa-abort-chat");
});

describe("OpenAI Agents mid-turn steering", () => {
  it("injects steered message into the next model call via RunState.addInput and persists it to session", async () => {
    const model = scriptedModel([
      { name: "Read", args: { text: "prod.log" } },
      { name: "end_turn", args: { text: "Switched to staging per your note" } },
    ]);

    let queued: TurnInputMessage[] = [
      {
        text: "Wait, read staging.log instead",
        senderName: "Ada",
        senderHandle: "ada",
        messageId: 707,
      },
    ];
    const takeSteeringMessages = vi.fn(() => {
      if (queued.length === 0) return undefined;
      const out = queued;
      queued = [];
      return out;
    });

    await driveAgentRun({
      chatId: "oa-steer-chat",
      prompt: "Check prod.log",
      systemPrompt: "sys",
      activeModel: model,
      mcpBundle: emptyBundle,
      abortController: new AbortController(),
      state: createStreamState("oa-steer-chat"),
      onToolUse: undefined,
      isGroup: true,
      takeSteeringMessages,
    });

    // Model call 1 ran `Read`; steering pulled once after `Read`, NOT after `end_turn`.
    expect(model.calls).toHaveLength(2);
    expect(takeSteeringMessages).toHaveBeenCalledTimes(1);

    // Model call 2 received the steered message as a user message with sender & id.
    const secondInputJson = JSON.stringify(model.calls[1].input);
    expect(secondInputJson).toContain(
      "New message arrived while you were working",
    );
    expect(secondInputJson).toContain("[Ada (@ada)] [msg_id:707]");
    expect(secondInputJson).toContain("Wait, read staging.log instead");

    // MemorySession also persisted the steered message for future turns.
    const saved = await getOrCreateSession("oa-steer-chat").getItems();
    expect(JSON.stringify(saved)).toContain("Wait, read staging.log instead");
  });

  it("never pulls steering messages when a final delivery tool (end_turn) terminates the run", async () => {
    const model = scriptedModel([
      { name: "end_turn", args: { text: "all done" } },
    ]);
    const takeSteeringMessages = vi.fn(() => [
      { text: "follow-up", senderName: "Ada", messageId: 708 },
    ]);

    await driveAgentRun({
      chatId: "oa-end-turn-chat",
      prompt: "Quick check",
      systemPrompt: "sys",
      activeModel: model,
      mcpBundle: emptyBundle,
      abortController: new AbortController(),
      state: createStreamState("oa-end-turn-chat"),
      onToolUse: undefined,
      isGroup: false,
      takeSteeringMessages,
    });

    expect(model.calls).toHaveLength(1);
    expect(takeSteeringMessages).not.toHaveBeenCalled();
  });

  it("never pulls steering messages once the run is already aborted or terminated", async () => {
    const model = scriptedModel([{ name: "Read", args: { text: "a.log" } }]);
    const abortController = new AbortController();
    const state = createStreamState("oa-abort-chat");
    state.turnTerminated = true;
    const takeSteeringMessages = vi.fn(() => [
      { text: "should stay queued", senderName: "Ada", messageId: 709 },
    ]);

    await driveAgentRun({
      chatId: "oa-abort-chat",
      prompt: "Check a.log",
      systemPrompt: "sys",
      activeModel: model,
      mcpBundle: emptyBundle,
      abortController,
      state,
      onToolUse: undefined,
      isGroup: false,
      takeSteeringMessages,
    }).catch(() => {
      /* scriptedModel stops after call 1 if loop continues */
    });

    expect(takeSteeringMessages).not.toHaveBeenCalled();
  });
});
