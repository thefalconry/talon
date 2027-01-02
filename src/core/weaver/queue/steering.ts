/**
 * Mid-turn steering controller for Weaver turns (issue #1541, step 2).
 *
 * When a user message arrives while a turn is already running on a steering-
 * capable backend (`ChatBackend.supportsSteering`), it lands in the chat's
 * normal FIFO queue. At the next non-terminating tool boundary, the backend
 * calls `controller.take()`, which atomically pulls consecutive compatible
 * waiting messages out of the FIFO and records them against the active turn.
 *
 * Guarantees enforced here:
 *   1. **Permission separation** — `take()` gates every candidate through
 *      `canCoalesceWith(head, scope, candidate)` and re-checks with
 *      `verifyBatchScope(taken, scope)`. Messages with a different `ToolScope`
 *      (`operator` vs `guest`) are NEVER steered into the running turn;
 *      pulling stops at the first incompatible item to preserve FIFO order.
 *   2. **No message lost on failure/timeout/internal retry** — each steered
 *      batch snapshots the turn's outbound delivery counters (bridge sends +
 *      delivered `assistant_message` events). If the turn fails, times out,
 *      or internally restarts (second `run_started` event) with no delivery
 *      having succeeded after a steered batch was offered, those entries are
 *      re-queued at the front of `Thread` so they run as the next turn.
 *   3. **None answered twice** — steered entries are removed from the FIFO
 *      before injection (so they get no turn of their own on success), and
 *      batches that already saw a delivery after being offered are NOT
 *      re-queued on later failure.
 *   4. **Clean `/stop` behaviour** — when the running turn was stopped by
 *      the user (`head.lifecycle.killed`), nothing new is claimed and already-
 *      steered entries are settled as aborted rather than re-queued.
 */

import type { ExecuteResult, TurnInputMessage } from "../../types.js";
import type { ToolScope } from "../../mcp-hub/guest-scope.js";
import { logDebug } from "../../../util/log.js";
import { closeTurnScope } from "../../../util/logging/turn-scope.js";
import { logTurnEnd } from "../turn-log.js";
import type { Thread } from "../thread.js";
import {
  canCoalesceWith,
  expandEntryMessages,
  MAX_COALESCED_MESSAGES,
  verifyBatchScope,
  type QueuedTurnEntry,
} from "./waiting-batch.js";

type SteeredBatch = {
  entries: QueuedTurnEntry[];
  bridgeCountAtSteer: number;
  assistantCountAtSteer: number;
};

export type TurnSteeringDeps = {
  thread: Thread;
  head: QueuedTurnEntry;
  scope: ToolScope;
  runner: (entry: QueuedTurnEntry) => Promise<void>;
  getBridgeMessageCount: () => number;
  settleKilled: (entry: QueuedTurnEntry) => void;
};

export class TurnSteeringController {
  private readonly batches: SteeredBatch[] = [];
  private assistantMessagesDelivered = 0;
  private runStartedCount = 0;

  constructor(private readonly deps: TurnSteeringDeps) {}

  /** Called by the Shuttle when the backend emits `run_started`. */
  onRunStarted(): void {
    this.runStartedCount++;
    // A second `run_started` means the backend internally retried the turn
    // (session expiry, context overflow, model fallback) with only the
    // original prompt. Put back un-delivered steered messages so they aren't
    // silently dropped by the retry.
    if (this.runStartedCount > 1) {
      this.requeueUndelivered();
    }
  }

  /**
   * Called by the Shuttle ONLY after an `assistant_message` event has been
   * successfully delivered to the frontend sink without throwing.
   */
  onAssistantMessageDelivered(): void {
    this.assistantMessagesDelivered++;
  }

  /**
   * Pull consecutive compatible waiting messages from the chat's FIFO at a
   * non-terminating tool boundary. Returns `undefined` when nothing eligible
   * is waiting or when this turn cannot accept steered input.
   */
  take(): readonly TurnInputMessage[] | undefined {
    const { head, scope, thread } = this.deps;
    if (head.lifecycle.killed) return undefined;
    if (head.params.source !== "message") return undefined;

    const remainingCapacity = MAX_COALESCED_MESSAGES - this.totalSteeredCount();
    if (remainingCapacity <= 0) return undefined;

    const { taken, killed } = thread.takeWaitingTurns((candidate) => {
      if (candidate.lifecycle.killed) return "skip-killed";
      return canCoalesceWith(head, scope, candidate) ? "take" : "stop";
    }, remainingCapacity);

    for (const dropped of killed) this.deps.settleKilled(dropped);
    if (taken.length === 0) return undefined;

    // Defense-in-depth scope check: never steer a non-matching scope into
    // this turn. Put entries straight back if anything ever disagrees.
    if (verifyBatchScope(taken, scope) !== scope) {
      thread.requeueFront(taken, this.deps.runner);
      return undefined;
    }

    this.batches.push({
      entries: taken,
      bridgeCountAtSteer: this.deps.getBridgeMessageCount(),
      assistantCountAtSteer: this.assistantMessagesDelivered,
    });

    const messages = taken.flatMap((entry) => expandEntryMessages(entry));
    logDebug(
      "dispatcher",
      `steered ${messages.length} mid-turn message(s) into turn=${head.trace.turnId} chat=${head.params.chatId} scope=${scope}`,
    );
    return messages;
  }

  /**
   * Re-queue any steered entries that saw NO outbound delivery after being
   * offered to the model. Preserves chronological order at the front of the
   * chat's FIFO ahead of any newer queued messages.
   */
  requeueUndelivered(): QueuedTurnEntry[] {
    const currentBridge = this.deps.getBridgeMessageCount();
    const requeued: QueuedTurnEntry[] = [];
    const kept: SteeredBatch[] = [];

    for (const batch of this.batches) {
      const deliveredAfter =
        currentBridge > batch.bridgeCountAtSteer ||
        this.assistantMessagesDelivered > batch.assistantCountAtSteer;
      if (deliveredAfter) {
        kept.push(batch);
      } else {
        const alive = batch.entries.filter((e) => !e.lifecycle.killed);
        const dead = batch.entries.filter((e) => e.lifecycle.killed);
        requeued.push(...alive);
        if (dead.length > 0) kept.push({ ...batch, entries: dead });
      }
    }

    this.batches.length = 0;
    this.batches.push(...kept);
    if (requeued.length > 0) {
      logDebug(
        "dispatcher",
        `re-queued ${requeued.length} un-delivered steered message(s) chat=${this.deps.head.params.chatId}`,
      );
      this.deps.thread.requeueFront(requeued, this.deps.runner);
    }
    return requeued;
  }

  /** Settle all steered entries after the host turn completed normally (or via clean interrupt). */
  settleSucceeded(result: ExecuteResult): void {
    const interrupted = this.deps.head.lifecycle.killed;
    // If only the host turn was killed (targeted kill) while a steered entry
    // was NOT killed and saw no delivery after steering, put it back so it
    // isn't silently lost. On `/stop` (`killChatTurns`), every steered entry
    // is already marked `killed`, so `requeueUndelivered()` skips them.
    if (interrupted) {
      this.requeueUndelivered();
    }
    const all = this.drainAllBatches();
    if (all.length === 0) return;
    this.deps.thread.releaseInFlight(all.length);
    for (const entry of all) {
      if (interrupted || entry.lifecycle.killed) {
        entry.task.fail(new Error("interrupted by kill"));
        logTurnEnd(entry.trace, "aborted", {
          reason: "interrupted-after-steer",
        });
      } else {
        entry.task.succeed();
        logTurnEnd(entry.trace, "ok", { reason: "steered" });
      }
      entry.trace.tools.close();
      closeTurnScope(entry.logScope);
      entry.resolve(result);
    }
  }

  /**
   * Settle steered entries after the host turn threw, timed out, or was
   * stopped. Un-delivered, un-killed batches are re-queued ahead of newer
   * queued messages; stopped entries reject with the host's stopped error;
   * entries that ALREADY saw an outbound delivery after being offered resolve
   * cleanly so frontend catch-and-retry loops cannot re-run and double-answer
   * them (and cannot post duplicate error bubbles alongside the host turn).
   */
  settleFailed(err: unknown): void {
    this.requeueUndelivered();
    const remaining = this.drainAllBatches();
    if (remaining.length === 0) return;
    this.deps.thread.releaseInFlight(remaining.length);
    const hostStopped = this.deps.head.lifecycle.killed;
    const deliveredBridgeCount = this.deps.getBridgeMessageCount();
    for (const entry of remaining) {
      const stopped = hostStopped || entry.lifecycle.killed;
      if (stopped) {
        entry.task.fail(err);
        logTurnEnd(entry.trace, "aborted", { reason: "stopped-after-steer" });
        entry.trace.tools.close();
        closeTurnScope(entry.logScope);
        entry.reject(err);
      } else {
        entry.task.succeed();
        logTurnEnd(entry.trace, "ok", {
          reason: "steered-delivered-before-error",
        });
        entry.trace.tools.close();
        closeTurnScope(entry.logScope);
        entry.resolve({
          text: "",
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          bridgeMessageCount: deliveredBridgeCount,
        });
      }
    }
  }

  private totalSteeredCount(): number {
    let n = 0;
    for (const batch of this.batches) n += batch.entries.length;
    return n;
  }

  private drainAllBatches(): QueuedTurnEntry[] {
    const all = this.batches.flatMap((b) => b.entries);
    this.batches.length = 0;
    return all;
  }
}
