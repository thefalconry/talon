/**
 * #1435 — a turn ended by `end_turn` must be saved whole to the chat's
 * session (tool calls + tool results), not just the user message, and
 * must not make a wrap-up model call. Drives the real `run()` through
 * `driveAgentRun` with a scripted fake `Model`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Model, ModelRequest } from "@openai/agents";

vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

const toolCalls: Array<{ name: string; input: unknown }> = [];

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
      execute: async (input) => {
        toolCalls.push({ name, input });
        return `${name} ok`;
      },
    });
  return {
    OPENAI_AGENTS_BUILTIN_TOOLS: [
      make("end_turn"),
      make("react"),
      make("Read"),
    ],
  };
});

const { driveAgentRun } =
  await import("../backend/openai-agents/handler/message.js");
const { getOrCreateSession, clearChatSession } =
  await import("../backend/openai-agents/state.js");
const { createStreamState } = await import("../backend/runtime/index.js");

type Step = { name: string; args: Record<string, unknown> } | { text: string };

/** A model that plays back one scripted output per call. */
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
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
  };
  return {
    calls,
    async getResponse(req) {
      calls.push(req);
      const n = i++;
      return { usage, output: outputFor(n), responseId: `r_${n}` } as never;
    },
    async *getStreamedResponse(req) {
      calls.push(req);
      const n = i++;
      yield {
        type: "response_done",
        response: { id: `r_${n}`, usage, output: outputFor(n) },
      } as never;
    },
  };
}

async function runTurn(chatId: string, model: Model, prompt: string) {
  const state = createStreamState(chatId);
  await driveAgentRun({
    chatId,
    prompt,
    systemPrompt: "test",
    activeModel: model,
    mcpBundle: { servers: [] } as never,
    abortController: new AbortController(),
    state,
    onToolUse: undefined,
  });
  return state;
}

function itemTypes(items: unknown[]): string[] {
  return items.map((it) => {
    const o = it as { type?: string; role?: string };
    return o.type === "message" || !o.type ? `msg:${o.role}` : o.type;
  });
}

describe("openai-agents: turn terminator keeps the turn in the session (#1435)", () => {
  beforeEach(() => {
    toolCalls.length = 0;
  });

  it("saves the tool call, its result and the end_turn call, with no wrap-up model call", async () => {
    const chatId = "t1435-a";
    clearChatSession(chatId);
    const model = scriptedModel([
      { name: "Read", args: { text: "file.txt" } },
      { name: "end_turn", args: { text: "It says hello." } },
      { text: "wrap-up that must never be requested" },
    ]);

    const state = await runTurn(chatId, model, "What does the file say?");

    expect(state.turnTerminated).toBe(true);
    expect(model.calls).toHaveLength(2);
    expect(toolCalls.map((c) => c.name)).toEqual(["Read", "end_turn"]);

    const items = await getOrCreateSession(chatId).getItems();
    expect(itemTypes(items)).toEqual([
      "msg:user",
      "function_call",
      "function_call_result",
      "function_call",
      "function_call_result",
    ]);
  });

  it("the next turn sees the earlier assistant work", async () => {
    const chatId = "t1435-b";
    clearChatSession(chatId);
    await runTurn(
      chatId,
      scriptedModel([{ name: "end_turn", args: { text: "first reply" } }]),
      "first",
    );
    const second = scriptedModel([
      { name: "end_turn", args: { text: "second reply" } },
    ]);
    await runTurn(chatId, second, "second");

    const input = second.calls[0]?.input;
    expect(Array.isArray(input)).toBe(true);
    const types = itemTypes(input as unknown[]);
    // first user msg, its end_turn call + result, then the new user msg
    expect(types.slice(0, 3)).toEqual([
      "msg:user",
      "function_call",
      "function_call_result",
    ]);
    expect(types[types.length - 1]).toBe("msg:user");
  });

  it("react with end_turn: false does not end the run", async () => {
    const chatId = "t1435-c";
    clearChatSession(chatId);
    const model = scriptedModel([
      { name: "react", args: { end_turn: false } },
      { name: "end_turn", args: { text: "done" } },
    ]);

    await runTurn(chatId, model, "hi");

    expect(model.calls).toHaveLength(2);
    expect(toolCalls.map((c) => c.name)).toEqual(["react", "end_turn"]);
  });

  it("a plain react ends the run", async () => {
    const chatId = "t1435-d";
    clearChatSession(chatId);
    const model = scriptedModel([
      { name: "react", args: {} },
      { text: "wrap-up that must never be requested" },
    ]);

    const state = await runTurn(chatId, model, "hi");

    expect(state.turnTerminated).toBe(true);
    expect(model.calls).toHaveLength(1);
  });
});
