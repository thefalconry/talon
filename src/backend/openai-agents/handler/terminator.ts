/**
 * Stop an OpenAI Agents run cleanly after a turn terminator (`end_turn`,
 * `send`-style delivery, `react` without `end_turn: false`).
 *
 * The run used to be stopped by aborting it once the terminator's
 * `tool_output` arrived. In `@openai/agents-core` a cancelled streaming
 * run never reaches the code that writes the turn to the session, so only
 * the user message was kept and the next turn saw no assistant replies
 * (#1435). Ending the run through `toolUseBehavior` instead makes the SDK
 * finish normally after the terminator's output: no wrap-up model call,
 * and the whole turn (tool calls, tool results) is saved.
 *
 * The behaviour function only sees tool results, not the call arguments,
 * and `react` needs its `end_turn` flag. The arguments are captured per
 * call id from the agent's `agent_tool_start` hook, which fires before
 * each tool runs and so always before the behaviour function is asked.
 */

import type { Agent } from "@openai/agents";
import { isTurnTerminator } from "../../../core/tools/index.js";

type ToolCallLike = {
  callId?: unknown;
  name?: unknown;
  arguments?: unknown;
};

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* not JSON — treat as no arguments */
    }
  }
  return {};
}

/**
 * Make `agent` end its run right after a turn-terminating tool returns.
 * Mutates the agent: installs an `agent_tool_start` listener and sets
 * `toolUseBehavior`. Call once per agent, before `run()`.
 *
 * When a non-terminating tool batch finishes (so the run will make another
 * model call), optional `onContinue` runs right before returning
 * `{ isFinalOutput: false }` — the exact tool-boundary hook mid-turn
 * steering uses to stage waiting messages via `RunState.addInput()`.
 */
export function stopAtTurnTerminator(
  agent: Agent,
  onContinue?: () => void | Promise<void>,
): void {
  const argsByCallId = new Map<string, Record<string, unknown>>();

  agent.on("agent_tool_start", (_ctx, _tool, details) => {
    const call = details?.toolCall as ToolCallLike | undefined;
    if (call && typeof call.callId === "string") {
      argsByCallId.set(call.callId, parseArgs(call.arguments));
    }
  });

  agent.toolUseBehavior = async (_ctx, toolResults) => {
    const terminated = toolResults.some((result) => {
      if (result.type !== "function_output") return false;
      const raw = result.runItem.rawItem as ToolCallLike | undefined;
      const callId = typeof raw?.callId === "string" ? raw.callId : undefined;
      const name =
        typeof raw?.name === "string" ? raw.name : (result.tool.name ?? "");
      const args = callId ? argsByCallId.get(callId) : undefined;
      return isTurnTerminator(name, args ?? {});
    });
    for (const result of toolResults) {
      const raw = result.runItem.rawItem as ToolCallLike | undefined;
      if (typeof raw?.callId === "string") argsByCallId.delete(raw.callId);
    }
    if (terminated) {
      return { isFinalOutput: true, isInterrupted: undefined, finalOutput: "" };
    }
    await onContinue?.();
    return { isFinalOutput: false, isInterrupted: undefined };
  };
}
