import { beforeEach, describe, it, expect, vi } from "vitest";

vi.mock("../util/log.js", () => ({
  log: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

// Control the three routing helpers gateway.ts consults for chat-free dispatch.
const h = vi.hoisted(() => ({
  agent: vi.fn(async (_body: unknown, _id: string) => null as unknown),
  chatFree: vi.fn(
    async (_body: unknown) => ({ ok: true, marker: "chat-free" }) as unknown,
  ),
  shared: vi.fn(async (..._args: unknown[]) => null as unknown),
  isChatFree: new Set<string>(["list_devices"]),
}));

vi.mock("../core/engine/gateway-actions/index.js", () => ({
  handleSharedAction: h.shared,
  handleAgentContextAction: (b: unknown, id: string) => h.agent(b, id),
  handleChatFreeAction: (b: unknown) => h.chatFree(b),
  isChatFreeAction: (a: string) => h.isChatFree.has(a),
}));

import { Gateway } from "../core/engine/gateway.js";

describe("agent context reaching chat-free actions", () => {
  it("routes a chat-free action from an agent context to the chat-free handler", async () => {
    const g = new Gateway();
    // handleAgentContextAction returns null (not an agent action); the action
    // is chat-free, so it must fall through rather than fail chat routing.
    const r = await (
      g as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction({ action: "list_devices", _chatId: "agent:abc" });
    expect(r).toEqual({ ok: true, marker: "chat-free" });
    expect(h.chatFree).toHaveBeenCalled();
  });

  it("still refuses a genuinely chat-scoped action from an agent context", async () => {
    const g = new Gateway();
    const r = await (
      g as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction({ action: "send_message", _chatId: "agent:abc" });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^No active chat context: .*chat_id/),
    });
    expect(h.shared).not.toHaveBeenCalled();
  });
});

describe("background runs calling chat-optional actions", () => {
  const act = (body: Record<string, unknown>): Promise<unknown> =>
    (
      new Gateway() as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction(body);

  beforeEach(() => {
    h.shared.mockReset();
    h.shared.mockResolvedValue({ ok: true, text: "ran" });
  });

  it.each(["heartbeat", "agent:abc"])(
    "runs the shell for %s without a chat",
    async (label) => {
      const body = { action: "native_bash", command: "id", _chatId: label };
      expect(await act(body)).toMatchObject({ ok: true, text: "ran" });
      expect(h.shared.mock.calls[0]?.[1]).toBe(0);
      expect(h.shared.mock.calls[0]?.[3]).toBe(label);
    },
  );

  it.each(["", "dream", "12345", "teams_chat_x"])(
    "refuses the shell for a caller that is not a background run (%j)",
    async (label) => {
      const body = { action: "native_bash", command: "id", _chatId: label };
      expect(await act(body)).toEqual({
        ok: false,
        error: "No active chat context",
      });
      expect(h.shared).not.toHaveBeenCalled();
    },
  );

  it.each(["recall", "read_history", "trigger_list", "teleport"])(
    "still makes %s name its chat",
    async (action) => {
      expect(await act({ action, _chatId: "heartbeat" })).toMatchObject({
        ok: false,
      });
      expect(h.shared).not.toHaveBeenCalled();
    },
  );

  it("reports a handler that throws instead of rejecting", async () => {
    h.shared.mockRejectedValue(new Error("boom"));
    expect(
      await act({ action: "plan_usage", _chatId: "heartbeat" }),
    ).toMatchObject({ ok: false, error: "plan_usage: boom" });
  });

  it("hands a chat-free action the chat's string id, not the derived number", async () => {
    const g = new Gateway();
    g.setContext(4242, "d_native_chat");
    await (
      g as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction({ action: "list_devices", _chatId: "4242" });
    expect(h.chatFree).toHaveBeenLastCalledWith(
      expect.objectContaining({ _chatId: "d_native_chat" }),
    );
    g.clearContext(4242);
  });

  it("still hands over the string id once the chat's turn has ended", async () => {
    const g = new Gateway();
    g.setContext(4343, "d_ended_turn");
    g.clearContext(4343);
    await (
      g as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction({ action: "list_devices", _chatId: "4343" });
    expect(h.chatFree).toHaveBeenLastCalledWith(
      expect.objectContaining({ _chatId: "d_ended_turn" }),
    );
  });

  it("leaves a number from a chat never seen as it is", async () => {
    const g = new Gateway();
    await (
      g as unknown as {
        handleAction: (b: Record<string, unknown>) => Promise<unknown>;
      }
    ).handleAction({ action: "list_devices", _chatId: "352042062" });
    expect(h.chatFree).toHaveBeenLastCalledWith(
      expect.objectContaining({ _chatId: "352042062" }),
    );
  });
});
