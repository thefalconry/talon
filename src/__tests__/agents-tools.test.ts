/**
 * The sub-agent tool family and the actions behind it.
 *
 * Three things are worth pinning: every tool routes to the action of the same
 * name (the model's vocabulary and the gateway's must not drift), the
 * agent-side tools refuse a chat caller, and the chat-side ones only see their
 * own chat's agents.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { z } from "zod";
import {
  agentTools,
  boardTools,
  preflightTools,
} from "../core/tools/ops/agents.js";
import {
  agentContextActions,
  agentHandlers,
} from "../core/engine/gateway-actions/agents/index.js";
import {
  handleAgentContextAction,
  isAgentContextAction,
} from "../core/engine/gateway-actions/index.js";
import {
  agentContextLabel,
  agentRegistry,
  deliverToAgent,
  initAgentDelivery,
  type AgentParent,
  type AgentRecord,
} from "../core/agents/index.js";
import type {
  ActionResult,
  ExecuteParams,
  ExecuteResult,
} from "../core/types.js";

const CHAT: AgentParent = { kind: "chat", chatId: "d_77", numericChatId: 77 };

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

function live(parent: AgentParent, label = "probe"): AgentRecord {
  const outcome = agentRegistry.register(
    {
      label,
      brief: "a brief nobody else should see",
      parent,
      backendId: "claude",
    },
    {
      maxConcurrent: 10,
      maxDepth: 3,
      defaultTimeoutMs: 1000,
      stallTimeoutMs: 0,
      minHeadroomPct: 0,
    },
  );
  if (!outcome.ok) throw new Error(outcome.error);
  agentRegistry.start(outcome.record.id, {
    model: "sonnet",
    abort: new AbortController(),
  });
  return agentRegistry.get(outcome.record.id) as AgentRecord;
}

/** Call an action as a chat would. */
function asChat(
  action: string,
  body: Record<string, unknown> = {},
): Promise<ActionResult> | ActionResult {
  const handler = agentHandlers[action];
  if (!handler) throw new Error(`no handler for ${action}`);
  return handler({ action, ...body }, 77, undefined, "d_77");
}

/** Call an action as a running sub-agent would (via the gateway's route). */
async function asAgent(
  agentId: string,
  action: string,
  body: Record<string, unknown> = {},
): Promise<ActionResult> {
  const result = await handleAgentContextAction(
    { action, ...body },
    agentContextLabel(agentId),
  );
  if (!result) throw new Error(`action ${action} was not routed`);
  return result;
}

beforeEach(() => {
  agentRegistry.resetForTest();
  execute.mockClear();
  initAgentDelivery({ execute });
});

afterEach(() => {
  agentRegistry.resetForTest();
});

describe("tool → action routing", () => {
  it("routes every tool to the bridge action of the same name", async () => {
    for (const tool of [...agentTools, ...boardTools, ...preflightTools]) {
      const seen: string[] = [];
      await tool.execute({ probe: 1 }, async (action) => {
        seen.push(action);
        return { ok: true };
      });
      expect(seen).toEqual([tool.name]);
    }
  });

  it("has a gateway handler for every tool, and no orphan handlers", () => {
    const toolNames = [...agentTools, ...boardTools, ...preflightTools]
      .map((tool) => tool.name)
      .sort();
    expect(Object.keys(agentHandlers).sort()).toEqual(toolNames);
    expect([...agentContextActions].sort()).toEqual(toolNames);
    for (const name of toolNames) expect(isAgentContextAction(name)).toBe(true);
    expect(isAgentContextAction("send")).toBe(false);
  });

  it("tags the whole family `agents`", () => {
    expect(agentTools.every((tool) => tool.tag === "agents")).toBe(true);
  });
});

describe("agent-side actions", () => {
  it("refuse a chat caller rather than silently no-oping", async () => {
    for (const action of ["report_result", "message_parent", "check_inbox"]) {
      const result = await asChat(action, { summary: "x", text: "x" });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("only callable inside a sub-agent run");
    }
  });

  it("refuse an agent id that is no longer live", async () => {
    const record = live(CHAT);
    agentRegistry.settle(record.id, { state: "done" });
    const result = await asAgent(record.id, "report_result", { summary: "x" });
    expect(result.ok).toBe(false);
  });

  it("record a result once and refuse a second report", async () => {
    const record = live(CHAT);
    const first = await asAgent(record.id, "report_result", {
      summary: "found it",
      details: "here",
    });
    expect(first.ok).toBe(true);
    expect(agentRegistry.get(record.id)?.result).toEqual({
      summary: "found it",
      details: "here",
    });
    const second = await asAgent(record.id, "report_result", { summary: "no" });
    expect(second.ok).toBe(false);
    expect(second.error).toContain("already reported");
  });

  it("drain the inbox exactly once", async () => {
    const record = live(CHAT);
    await asChat("send_to_agent", { agent_id: record.id, text: "look at #12" });
    const drained = await asAgent(record.id, "check_inbox");
    expect(drained.text).toContain("look at #12");
    const empty = await asAgent(record.id, "check_inbox");
    expect(empty.text).toContain("Inbox empty");
  });

  it("message_parent returns immediately and wakes the parent chat", async () => {
    const record = live(CHAT);
    const result = await asAgent(record.id, "message_parent", {
      text: "still working",
    });
    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
  });
});

describe("chat-side actions", () => {
  it("lists this chat's agents and its descendants, never another chat's", async () => {
    const mine = live(CHAT, "mine");
    live({ kind: "agent", agentId: mine.id }, "my-child");
    live({ kind: "chat", chatId: "d_99", numericChatId: 99 }, "theirs");

    const result = await asChat("list_agents");
    expect(result.text).toContain("mine");
    expect(result.text).toContain("my-child");
    expect(result.text).not.toContain("theirs");
  });

  it("lists live agents and recently settled ones, and only counts the old ones (64 entries in production)", async () => {
    const t0 = Date.now();
    const old = live(CHAT, "settled-yesterday");
    const now = vi.spyOn(Date, "now").mockReturnValue(t0 - 24 * 60 * 60_000);
    agentRegistry.settle(old.id, { state: "done" });
    now.mockReturnValue(t0 - 60 * 60_000);
    const recent = live(CHAT, "settled-an-hour-ago");
    agentRegistry.settle(recent.id, { state: "failed" });
    now.mockRestore();
    live(CHAT, "still-running");

    const result = await asChat("list_agents");
    expect(result.text).toContain("still-running");
    expect(result.text).toContain("settled-an-hour-ago");
    expect(result.text).not.toContain("settled-yesterday");
    expect(result.text).toContain("Agents (2 of 3");
    expect(result.text).toContain("1 agent(s) settled more than 6h ago");
    expect(result.text).toContain("include_all: true");

    const everything = await asChat("list_agents", { include_all: true });
    expect(everything.text).toContain("settled-yesterday");
    expect(everything.text).not.toContain("not shown");

    const wider = await asChat("list_agents", { since_hours: 48 });
    expect(wider.text).toContain("settled-yesterday");

    const narrower = await asChat("list_agents", { since_hours: 0.5 });
    expect(narrower.text).not.toContain("settled-an-hour-ago");
    expect(narrower.text).toContain("still-running");
  });

  it("never leaks the brief through status", async () => {
    const record = live(CHAT);
    const result = await asChat("agent_status", { agent_id: record.id });
    expect(result.ok).toBe(true);
    expect(result.text).not.toContain("a brief nobody else should see");
    expect(result.text).toContain(record.id);
  });

  it("refuses an agent id belonging to another chat", async () => {
    const other = live({ kind: "chat", chatId: "d_99", numericChatId: 99 });
    const result = await asChat("agent_status", { agent_id: other.id });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("No agent");
  });

  it("send_to_agent refuses a settled agent", async () => {
    const record = live(CHAT);
    agentRegistry.settle(record.id, { state: "done" });
    const result = await asChat("send_to_agent", {
      agent_id: record.id,
      text: "hi",
    });
    expect(result.ok).toBe(false);
  });

  it("kill_agent aborts a running agent and reports an already-settled one", async () => {
    const record = live(CHAT);
    const killed = await asChat("kill_agent", { agent_id: record.id });
    expect(killed.ok).toBe(true);
    expect(agentRegistry.killRequested(record.id)).toBe(true);

    agentRegistry.settle(record.id, { state: "killed" });
    const again = await asChat("kill_agent", { agent_id: record.id });
    expect(again.text).toContain("already settled");
  });

  it("wait_for_agent resolves on settlement", async () => {
    const record = live(CHAT);
    const waiting = asChat("wait_for_agent", {
      agent_id: record.id,
      timeout_s: 30,
    });
    agentRegistry.report(record.id, { summary: "all clear" });
    agentRegistry.settle(record.id, { state: "done" });
    const result = await waiting;
    expect(result.ok).toBe(true);
    expect(result.text).toContain("all clear");
    expect(result.text).toContain("State: done");
  });

  it("wait_for_agent returns the live state on timeout", async () => {
    const record = live(CHAT);
    const result = await asChat("wait_for_agent", {
      agent_id: record.id,
      timeout_s: 0,
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("still running");
  });

  it("spawn_agent validates its body before touching a backend", async () => {
    expect((await asChat("spawn_agent", { label: "x" })).error).toBe(
      "Missing brief",
    );
    expect((await asChat("spawn_agent", { brief: "x" })).error).toBe(
      "Missing label",
    );
    const badEffort = await asChat("spawn_agent", {
      brief: "x",
      label: "y",
      effort: "turbo",
    });
    expect(badEffort.error).toContain("Unknown effort");
    const badPreflight = await asChat("spawn_agent", {
      brief: "x",
      label: "y",
      preflight: "yes",
    });
    expect(badPreflight.error).toBe("preflight must be true or false");
    const badForce = await asChat("spawn_agent", {
      brief: "x",
      label: "y",
      force: "yes",
    });
    expect(badForce.error).toBe("force must be true or false");
  });

  it("spawn_agent exposes an optional boolean force param that names the guard", () => {
    const spawnTool = agentTools.find((tool) => tool.name === "spawn_agent");
    const param = spawnTool?.schema.force as z.ZodType | undefined;
    expect(param).toBeDefined();
    expect(param?.safeParse(undefined).success).toBe(true);
    expect(param?.safeParse(true).success).toBe(true);
    expect(param?.safeParse("yes").success).toBe(false);
    expect(spawnTool?.description).toContain("force: true");
    expect(spawnTool?.description).toContain("agents.minHeadroomPct");
  });

  it("spawn_agent exposes an optional boolean preflight param", () => {
    const spawnTool = agentTools.find((tool) => tool.name === "spawn_agent");
    const param = spawnTool?.schema.preflight as z.ZodType | undefined;
    expect(param).toBeDefined();
    expect(param?.safeParse(undefined).success).toBe(true);
    expect(param?.safeParse(true).success).toBe(true);
    expect(param?.safeParse("yes").success).toBe(false);
  });
});

describe("peer channel", () => {
  it("lists siblings, and says so plainly when there are none", async () => {
    const alone = live(CHAT, "alone");
    const solo = await asAgent(alone.id, "list_peers");
    expect(solo.ok).toBe(true);
    expect(solo.text).toContain("No peers");

    const other = live(CHAT, "other");
    const pair = await asAgent(alone.id, "list_peers");
    expect(pair.text).toContain(other.id);
    expect(pair.text).toContain("other");
    // never itself
    expect(pair.text).not.toContain(`ID: ${alone.id}`);
  });

  it("delivers a peer note into the sibling's inbox, naming the sender", async () => {
    const a = live(CHAT, "a");
    const b = live(CHAT, "b");
    const sent = await asAgent(a.id, "message_peer", {
      agent_id: b.id,
      text: "the categories are already set, don't re-derive them",
    });
    expect(sent.ok).toBe(true);

    const inbox = await asAgent(b.id, "check_inbox");
    expect(inbox.text).toContain("don't re-derive them");
    expect(inbox.text).toContain(a.id);
    // drained exactly once
    const again = await asAgent(b.id, "check_inbox");
    expect(again.text).toContain("Inbox empty");
  });

  // The boundary: messaging reaches the whole tree rooted in the caller's
  // chat — and never past it.
  it("reaches a cousin in the same tree but never an agent in another chat", async () => {
    const mine = live(CHAT, "mine");
    const sibling = live(CHAT, "sibling");
    const cousin = live({ kind: "agent", agentId: sibling.id }, "cousin");
    const stranger = live(
      { kind: "chat", chatId: "d_99", numericChatId: 99 },
      "stranger",
    );

    const toCousin = await asAgent(mine.id, "message_peer", {
      agent_id: cousin.id,
      text: "the schema changed",
    });
    expect(toCousin.ok).toBe(true);
    expect((await asAgent(cousin.id, "check_inbox")).text).toContain(
      "the schema changed",
    );

    for (const target of [stranger.id, "stranger"]) {
      const refused = await asAgent(mine.id, "message_peer", {
        agent_id: target,
        text: "hello",
      });
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("in your tree");
    }
    expect((await asAgent(stranger.id, "check_inbox")).text).toContain(
      "Inbox empty",
    );
    // and the stranger cannot see in either
    const theirs = await asAgent(stranger.id, "list_peers", { scope: "tree" });
    expect(theirs.text).not.toContain(mine.id);
  });

  it("lists the whole tree with relationships, and addresses by label", async () => {
    const parent = live(CHAT, "lead");
    const me = live({ kind: "agent", agentId: parent.id }, "me");
    const child = live({ kind: "agent", agentId: me.id }, "kid");
    const uncle = live(CHAT, "uncle");

    const tree = await asAgent(me.id, "list_peers", { scope: "tree" });
    expect(tree.ok).toBe(true);
    expect(tree.text).toMatch(/lead \[\w+\] — your parent/);
    expect(tree.text).toMatch(/kid \[\w+\] — your child/);
    expect(tree.text).toContain(uncle.id);
    expect(tree.text).not.toContain(`ID: ${me.id}`);

    const up = await asAgent(me.id, "message_peer", {
      agent_id: "lead",
      text: "found it",
    });
    expect(up.ok).toBe(true);
    expect((await asAgent(parent.id, "check_inbox")).text).toContain(
      "found it",
    );
    const down = await asAgent(me.id, "message_peer", {
      agent_id: child.id,
      text: "stop",
    });
    expect(down.ok).toBe(true);
  });

  it("refuses an ambiguous label and an unknown scope", async () => {
    const me = live(CHAT, "me");
    const a = live(CHAT, "worker");
    const b = live(CHAT, "worker");
    const result = await asAgent(me.id, "message_peer", {
      agent_id: "worker",
      text: "x",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ambiguous");
    expect(result.error).toContain(a.id);
    expect(result.error).toContain(b.id);
    const bad = await asAgent(me.id, "list_peers", { scope: "galaxy" });
    expect(bad.ok).toBe(false);
  });

  it("keeps list_peers' default view to siblings (a child is not a peer there)", async () => {
    const parent = live(CHAT, "parent");
    live({ kind: "agent", agentId: parent.id }, "child");
    const peers = await asAgent(parent.id, "list_peers");
    expect(peers.text).toContain("No peers");
  });

  it("refuses a chat caller", async () => {
    const a = live(CHAT, "a");
    for (const action of ["list_peers", "message_peer"]) {
      const result = await asChat(action, { agent_id: a.id, text: "x" });
      expect(result.ok).toBe(false);
    }
  });

  // Regression guard on the security line: messaging widened to siblings,
  // control did not. An agent must still not be able to kill its sibling.
  it("does not let a peer be killed or waited on", async () => {
    const a = live(CHAT, "a");
    const b = live(CHAT, "b");
    const killed = await asAgent(a.id, "kill_agent", { agent_id: b.id });
    expect(killed.ok).toBe(false);
    expect(agentRegistry.isLive(b.id)).toBe(true);
  });
});

describe("inbox unread notice on tool results", () => {
  it("appears on tool results while the calling agent has unread messages", async () => {
    const record = live(CHAT);
    deliverToAgent("parent", record.id, "important: check the config first");

    const result = await asAgent(record.id, "list_peers");
    expect(result.ok).toBe(true);
    expect(result.text).toContain("No peers");
    expect(result.text).toContain(
      "[inbox: 1 unread message(s) — call check_inbox now]",
    );
  });

  it("disappears immediately after check_inbox drains the inbox", async () => {
    const record = live(CHAT);
    deliverToAgent("parent", record.id, "step 1 instructions");

    // Before drain: tool result carries notice
    const before = await asAgent(record.id, "list_peers");
    expect(before.text).toContain(
      "[inbox: 1 unread message(s) — call check_inbox now]",
    );

    // check_inbox drains the mail and its own result does not carry the notice
    const drained = await asAgent(record.id, "check_inbox");
    expect(drained.ok).toBe(true);
    expect(drained.text).toContain("step 1 instructions");
    expect(drained.text).not.toContain("[inbox:");

    // Subsequent tool call has no unread messages, so no notice appears
    const after = await asAgent(record.id, "list_peers");
    expect(after.text).toContain("No peers");
    expect(after.text).not.toContain("[inbox:");
  });

  it("reflects the correct unread message count", async () => {
    const record = live(CHAT);
    deliverToAgent("parent", record.id, "note 1");
    deliverToAgent("peer-1", record.id, "note 2");
    deliverToAgent("peer-2", record.id, "note 3");

    const result = await asAgent(record.id, "list_peers");
    expect(result.text).toContain(
      "[inbox: 3 unread message(s) — call check_inbox now]",
    );
  });

  it("never appears for chat (non-agent) callers even when agents have unread messages", async () => {
    const record = live(CHAT);
    deliverToAgent("parent", record.id, "unread mail waiting");

    // Chat caller inspecting agents
    const listRes = await asChat("list_agents");
    expect(listRes.text).toContain(record.id);
    expect(listRes.text).not.toContain("[inbox:");

    const statusRes = await asChat("agent_status", { agent_id: record.id });
    expect(statusRes.text).toContain(record.id);
    expect(statusRes.text).not.toContain("[inbox:");
  });

  it("attaches to error results when an agent call fails with pending inbox messages", async () => {
    const record = live(CHAT);
    deliverToAgent("parent", record.id, "waiting mail");

    const failRes = await asAgent(record.id, "report_result", { summary: "" });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain("Missing summary");
    expect(failRes.error).toContain(
      "[inbox: 1 unread message(s) — call check_inbox now]",
    );
  });
});

describe("spawn_agent chat_id (background runs)", () => {
  const spawn = agentTools.find((t) => t.name === "spawn_agent")!;
  it("accepts an explicit chat_id and forwards it to the bridge", async () => {
    expect(spawn.schema.chat_id).toBeDefined();
    const bridge = vi.fn(async () => ({ ok: true }));
    const params = { brief: "b", label: "l", chat_id: "352042062" };
    await spawn.execute(params as never, bridge as never);
    expect(bridge).toHaveBeenCalledWith("spawn_agent", params);
  });
  it("keeps chat_id optional for chat mode", () => {
    expect(
      (spawn.schema.chat_id as z.ZodType).safeParse(undefined).success,
    ).toBe(true);
  });
});
