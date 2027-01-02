/**
 * Waiting-message batching for Weaver turns (issue #1541, step 1).
 *
 * When a turn finishes and the chat's FIFO queue already holds several user
 * messages, coalescing consecutive same-scope messages into one turn lets
 * the model see every correction or follow-up up front instead of answering
 * stale messages one turn at a time.
 *
 * Permission separation is enforced here (`canCoalesceWith` and
 * `verifyBatchScope`):
 *   - Only `source === "message"` turns participate — background work
 *     (`cron`, `trigger`, `agent`, `pulse`) always runs on its own turn.
 *   - `resolveTurnScope(candidate.params)` must equal the head message's
 *     `ToolScope` (`"operator"` or `"guest"`). Messages from senders with
 *     different scopes are NEVER merged; coalescing stops at the first
 *     scope boundary so strict FIFO order is preserved and nobody is
 *     starved or answered out of order.
 */

import type {
  ExecuteParams,
  ExecuteResult,
  TurnInputMessage,
} from "../../types.js";
import {
  GUEST_SCOPE_NOTICE,
  resolveTurnScope,
  type ToolScope,
} from "../../mcp-hub/guest-scope.js";
import type { TaskHandle } from "../../tasks/index.js";
import type { TurnTrace } from "../turn-log.js";
import type { TurnLogScope } from "../../../util/logging/turn-scope.js";

/** Upper bound on waiting messages folded into a single turn. */
export const MAX_COALESCED_MESSAGES = 20;

type TurnLifecycle = {
  started: boolean;
  killed: boolean;
  enqueuedAt: number;
};

export type QueuedTurnEntry = {
  readonly params: ExecuteParams;
  readonly task: TaskHandle;
  readonly lifecycle: TurnLifecycle;
  readonly trace: TurnTrace;
  readonly logScope: TurnLogScope;
  readonly receivedAt: number;
  readonly resolve: (result: ExecuteResult) => void;
  readonly reject: (err: unknown) => void;
};

/**
 * Config helper for `WeaverDeps.batchWaiting`. Defaults to `true` when
 * omitted so waiting-message batching is active out of the box, while
 * letting deployments opt out with `turns.batchWaiting: false`.
 */
export function resolveBatchWaiting(config: {
  turns?: { batchWaiting?: boolean };
}): boolean {
  return config.turns?.batchWaiting !== false;
}

/**
 * Config helper for `WeaverDeps.steering`. Defaults to `false` (off) so
 * mid-turn steering is strictly opt-in until enabled in config.
 */
export function resolveSteering(config: {
  turns?: { steering?: boolean };
}): boolean {
  return config.turns?.steering === true;
}

/**
 * Decide whether a waiting `candidate` immediately behind `head` may be
 * merged into `head`'s turn.
 *
 * This is the core permission boundary for waiting-message batching:
 *   1. Both must be user messages (`source === "message"`).
 *   2. Group vs DM flag and any per-run `modelOverride` must match.
 *   3. `resolveTurnScope(candidate.params)` must equal `headScope`.
 */
export function canCoalesceWith(
  head: QueuedTurnEntry,
  headScope: ToolScope,
  candidate: QueuedTurnEntry,
): boolean {
  if (head.params.source !== "message") return false;
  if (candidate.params.source !== "message") return false;
  if (candidate.params.isGroup !== head.params.isGroup) return false;
  if (candidate.params.modelOverride !== head.params.modelOverride) {
    return false;
  }
  return resolveTurnScope(candidate.params) === headScope;
}

/** Expand one queued entry into its ordered individual user messages. */
export function expandEntryMessages(
  entry: QueuedTurnEntry,
): TurnInputMessage[] {
  const existing = entry.params.messages;
  if (existing && existing.length > 0) {
    return existing.map((m) => ({
      ...m,
      receivedAt: m.receivedAt ?? entry.receivedAt,
    }));
  }
  return [
    {
      text: entry.params.prompt,
      senderName: entry.params.senderName,
      ...(entry.params.senderHandle !== undefined
        ? { senderHandle: entry.params.senderHandle }
        : {}),
      ...(entry.params.messageId !== undefined
        ? { messageId: entry.params.messageId }
        : {}),
      receivedAt: entry.receivedAt,
    },
  ];
}

/**
 * Defense-in-depth scope verification for a coalesced batch: every entry in
 * `batch` must independently resolve to `expectedScope`. If anything ever
 * disagrees, downgrade to `"guest"` rather than escalating a non-operator
 * message into an operator turn.
 */
export function verifyBatchScope(
  batch: readonly QueuedTurnEntry[],
  expectedScope: ToolScope,
): ToolScope {
  if (expectedScope === "guest") return "guest";
  return batch.every((e) => resolveTurnScope(e.params) === "operator")
    ? "operator"
    : "guest";
}

export type MergedTurn = {
  /** Combined params handed to `executeInner` (uses last entry's `onEvent`). */
  params: ExecuteParams;
  /** Verified tool scope shared by every message in the batch. */
  scope: ToolScope;
  /** Present only when the turn carries 2+ individual messages. */
  messages?: readonly TurnInputMessage[];
  /** Scope notice placed once before a guest-scoped multi-message batch. */
  scopeNotice?: string;
};

/**
 * Build a readable fallback text for multi-message turns. Used for memory
 * retrieval, session naming, trace logs, and stub backends that read
 * `ChatRunParams.text` without calling `formatUserPrompt`.
 */
function formatFallbackBatchText(
  messages: readonly TurnInputMessage[],
): string {
  return messages
    .map((m) => {
      const handle = m.senderHandle?.trim().replace(/^@+/, "");
      const who = handle ? `${m.senderName} (@${handle})` : m.senderName;
      const id = m.messageId !== undefined ? ` [msg_id:${m.messageId}]` : "";
      return `[${who}]${id}: ${m.text}`;
    })
    .join("\n\n");
}

/**
 * Combine one or more compatible waiting entries into a single turn's inputs.
 *
 * Delivery invariant: only ONE `onEvent` sink drives output for the merged
 * turn (the last entry with a sink, matching how frontend debounces target
 * the newest message's reply context). Callers never receive duplicate
 * `assistant_message` deliveries.
 */
export function mergeBatchEntries(
  batch: readonly QueuedTurnEntry[],
  headScope: ToolScope,
): MergedTurn {
  const scope = verifyBatchScope(batch, headScope);
  const first = batch[0];
  const last = batch[batch.length - 1];
  const expanded = batch.flatMap(expandEntryMessages);

  // Single-message fast path: preserve exact original params so single turns
  // stay byte-identical to pre-batching behaviour.
  if (batch.length === 1 && expanded.length <= 1) {
    return { params: first.params, scope };
  }

  // Pick the last entry that provided an onEvent sink so delivery happens
  // once and any fallback reply targets the newest waiting message.
  let onEvent = last.params.onEvent;
  if (!onEvent) {
    for (let i = batch.length - 1; i >= 0; i--) {
      if (batch[i].params.onEvent) {
        onEvent = batch[i].params.onEvent;
        break;
      }
    }
  }

  const prompt = formatFallbackBatchText(expanded);
  // Keep senderKeys consistent with the verified scope: when every entry
  // agrees on scope, pick the head's keys for operator or empty for guest.
  const senderKeys = scope === "operator" ? first.params.senderKeys : undefined;

  return {
    params: {
      ...last.params,
      prompt,
      senderKeys,
      messages: expanded,
      onEvent,
    },
    scope,
    messages: expanded,
    ...(scope === "guest" ? { scopeNotice: GUEST_SCOPE_NOTICE } : {}),
  };
}
