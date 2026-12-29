/**
 * A Claude one-shot ends on an account-wide failure the moment its `result`
 * says so, instead of waiting for the CLI to exit.
 *
 * Production (11 Dec, agt_3bd9f7a8 "phone2-untrim-1211"): the 5-hour limit
 * result arrived at 12:55:39, but a background task kept the CLI alive for
 * one more turn and the agent read as "running" until 12:56:19. The mocked
 * query below models that: after the failed result the iterator would only
 * finish once the test releases it (the CLI's exit).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const hoisted = vi.hoisted(() => ({
  messages: [] as unknown[],
  /** Resolves when the "CLI" exits; until then the iterator hangs. */
  exit: undefined as undefined | (() => void),
  close: vi.fn(),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(() => {
    const exited = new Promise<void>((resolve) => {
      hoisted.exit = resolve;
    });
    const gen = (async function* () {
      for (const msg of hoisted.messages) yield msg;
      await exited;
      throw new Error(
        "Claude Code returned an error result: (process exit, too late)",
      );
    })();
    return Object.assign(gen, {
      close: () => {
        hoisted.close();
        hoisted.exit?.();
      },
    });
  }),
}));

const { runOneShotAgent, accountFailureOf } =
  await import("../backend/claude-sdk/one-shot.js");

const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function result(text: string, isError = true): unknown {
  return {
    type: "result",
    subtype: "success",
    is_error: isError,
    result: text,
    usage,
  };
}

function run() {
  return runOneShotAgent({
    prompt: "hello",
    systemPrompt: "you are a test",
    workspace: "/tmp",
    model: "sonnet",
    contextLabel: "agent:agt_test",
    abortController: new AbortController(),
    appendLog: async () => {},
  });
}

beforeEach(() => {
  hoisted.close.mockClear();
  hoisted.exit = undefined;
});

describe("claude one-shot on a plan limit", () => {
  it("rejects as soon as the limit result arrives, and closes the query", async () => {
    hoisted.messages = [
      result("You've hit your 5-hour limit · resets 4pm (UTC)"),
    ];
    const outcome = await Promise.race([
      run().then(
        () => "resolved",
        (err: Error) => err.message,
      ),
      new Promise((r) => setTimeout(() => r("still running"), 500)),
    ]);
    expect(outcome).toBe(
      "Claude Code returned an error result: You've hit your 5-hour limit · resets 4pm (UTC)",
    );
    expect(hoisted.close).toHaveBeenCalledOnce();
  });

  it("does the same for a rejected login", async () => {
    hoisted.messages = [
      result("API Error: 401 Unauthorized · Please run /login"),
    ];
    await expect(run()).rejects.toThrow(/401 Unauthorized/);
    expect(hoisted.close).toHaveBeenCalledOnce();
  });

  it("leaves other error results to the CLI's own exit", async () => {
    hoisted.messages = [result("API Error: 500 Internal Server Error")];
    const pending = run();
    await new Promise((r) => setTimeout(r, 50));
    expect(hoisted.close).not.toHaveBeenCalled();
    hoisted.exit?.();
    await expect(pending).rejects.toThrow(/process exit/);
  });
});

describe("accountFailureOf", () => {
  it("ignores a successful result that merely mentions a limit", () => {
    expect(
      accountFailureOf(
        result("I hit your weekly limit earlier", false) as never,
      ),
    ).toBeUndefined();
  });

  it("reads the errors of a non-success subtype", () => {
    expect(
      accountFailureOf({
        type: "result",
        subtype: "error_during_execution",
        errors: ["You've hit your weekly limit · resets 8pm (UTC)"],
        usage,
      } as never),
    ).toMatch(/weekly limit/);
  });
});
