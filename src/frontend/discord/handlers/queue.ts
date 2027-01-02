/**
 * Message queue — debounces rapid-fire messages per chat (concatenating them
 * into a single agent turn) with one transient retry, then best-effort error
 * notification.
 */

import {
  classify,
  friendlyMessage,
  RETRY_ELAPSED_CAP_MS,
} from "../../../core/errors.js";
import type { TurnInputMessage } from "../../../core/types.js";
import {
  resolveTurnScope,
  type ToolScope,
} from "../../../core/mcp-hub/guest-scope.js";
import {
  recordMessageProcessed,
  recordMessageReceived,
  recordMessageSettled,
  recordError,
} from "../../../util/watchdog.js";
import { appendDailyLog } from "../../../storage/daily-log.js";
import { log, logError } from "../../../util/log.js";
import { processAndReply } from "./delivery.js";
import { sendChunked } from "./context.js";
import {
  messageQueues,
  DEBOUNCE_MS,
  MAX_QUEUED_PER_CHAT,
  type QueuedMessage,
} from "./state.js";
import type { TalonConfig } from "../../../core/config/index.js";

export function enqueueMessage(
  config: TalonConfig,
  chatId: string,
  numericChatId: number,
  msg: QueuedMessage,
): void {
  // Tell the watchdog work has arrived — stuck detection compares this
  // against processing completions (idle chats must never look wedged).
  recordMessageReceived();
  const stamped: QueuedMessage =
    msg.receivedAt !== undefined ? msg : { ...msg, receivedAt: Date.now() };
  const existing = messageQueues.get(chatId);
  if (existing) {
    if (existing.messages.length >= MAX_QUEUED_PER_CHAT) return;
    existing.messages.push(stamped);
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => flushQueue(chatId), DEBOUNCE_MS);
    return;
  }
  messageQueues.set(chatId, {
    messages: [stamped],
    timer: setTimeout(() => flushQueue(chatId), DEBOUNCE_MS),
    config,
    chatId,
    numericChatId,
  });
}

/**
 * Partition debounced Discord messages into maximal contiguous runs of the
 * same `ToolScope` so senders with different scopes are never merged at the
 * 500ms debounce boundary.
 */
export function splitDiscordBatchByScope(
  chatId: string,
  messages: readonly QueuedMessage[],
): Array<{ scope: ToolScope; messages: QueuedMessage[] }> {
  const runs: Array<{ scope: ToolScope; messages: QueuedMessage[] }> = [];
  for (const msg of messages) {
    const scope = resolveTurnScope({
      chatId,
      isGroup: msg.isGroup,
      source: "message",
      senderKeys: [`discord:${msg.senderId}`],
    });
    const tail = runs[runs.length - 1];
    if (tail && tail.scope === scope) {
      tail.messages.push(msg);
    } else {
      runs.push({ scope, messages: [msg] });
    }
  }
  return runs;
}

function toDiscordTurnMessages(
  messages: readonly QueuedMessage[],
): TurnInputMessage[] {
  return messages.map((m) => ({
    text: m.prompt,
    senderName: m.senderName,
    ...(m.senderUsername ? { senderHandle: m.senderUsername } : {}),
    messageId: m.messageId,
    ...(m.receivedAt !== undefined ? { receivedAt: m.receivedAt } : {}),
  }));
}

async function flushQueue(chatId: string): Promise<void> {
  const entry = messageQueues.get(chatId);
  if (!entry) return;
  messageQueues.delete(chatId);

  const { messages, config, numericChatId } = entry;
  const runs = splitDiscordBatchByScope(chatId, messages);
  await Promise.all(
    runs.map((run) =>
      flushScopeRun(config, chatId, numericChatId, run.messages, run.scope),
    ),
  );
}

async function flushScopeRun(
  config: TalonConfig,
  chatId: string,
  numericChatId: number,
  messages: QueuedMessage[],
  scope: ToolScope,
): Promise<void> {
  const first = messages[0];
  const last = messages[messages.length - 1];
  const combinedPrompt =
    messages.length === 1
      ? messages[0].prompt
      : messages.map((m) => m.prompt).join("\n\n");

  appendDailyLog(last.senderName, combinedPrompt, {
    chatTitle: last.chatTitle,
    username: last.senderUsername,
  });

  const singleSender = messages.every((m) => m.senderId === last.senderId);
  const senderKeys =
    scope === "operator"
      ? [`discord:${first.senderId}`]
      : singleSender
        ? [`discord:${last.senderId}`]
        : [];
  const turnMessages =
    messages.length > 1 ? toDiscordTurnMessages(messages) : undefined;

  const runTurn = () =>
    processAndReply({
      config,
      chatId,
      numericChatId,
      replyToId: last.replyToId,
      messageId: last.messageId,
      numericMessageId: last.numericMessageId,
      prompt: combinedPrompt,
      senderName: last.senderName,
      isGroup: last.isGroup,
      senderUsername: last.senderUsername,
      senderId: last.senderId,
      singleSender,
      senderKeys,
      messages: turnMessages,
      receivedAt: last.receivedAt,
      channel: last.channel,
      chatTitle: last.chatTitle,
    });

  const startedAt = Date.now();
  try {
    await runTurn();
    recordMessageProcessed();
  } catch (err) {
    const classified = classify(err);
    // A user-initiated /stop is an outcome, not a fault — the stop command
    // already acknowledged it; don't re-report it as an error.
    if (classified.reason === "stopped") {
      log("bot", `[${chatId}] turn stopped by user`);
      recordMessageSettled();
      return;
    }
    const promptPreview = combinedPrompt.slice(0, 100).replace(/\n/g, " ");
    logError(
      "bot",
      `[${chatId}] [${last.isGroup ? "guild" : "DM"}] [${last.senderName}] ${classified.reason}: ${classified.message} | prompt: "${promptPreview}"`,
    );
    recordError(classified.message);

    // Retry once for transient errors — but only when the failed attempt
    // was actually brief. An attempt that already ran for minutes (a remote
    // turn deadline) won't be saved by a 2s pause, and turns serialize per
    // chat, so the blind retry used to double a 10-minute stall for
    // everything queued behind it.
    const attemptMs = Date.now() - startedAt;
    if (classified.retryable && attemptMs >= RETRY_ELAPSED_CAP_MS) {
      log(
        "bot",
        `[${chatId}] Not retrying ${classified.reason}: the attempt already ran ${Math.round(attemptMs / 1000)}s`,
      );
    }
    if (classified.retryable && attemptMs < RETRY_ELAPSED_CAP_MS) {
      const delayMs = classified.retryAfterMs ?? 2000;
      log(
        "bot",
        `[${chatId}] Retrying after ${classified.reason} (${delayMs}ms)...`,
      );
      try {
        await new Promise((r) => setTimeout(r, delayMs));
        await runTurn();
        recordMessageProcessed();
        return;
      } catch (retryErr) {
        const retryClassified = classify(retryErr);
        logError("bot", `[${chatId}] Retry failed: ${retryClassified.message}`);
        recordMessageSettled();
        // Error-recovery send must never throw — if the network is fully down
        // the queue handler would otherwise propagate up and stall future
        // messages. Best-effort: notify if we can, log + move on otherwise.
        try {
          await sendChunked(
            last.channel,
            friendlyMessage(retryClassified),
            last.replyToId,
          );
        } catch (notifyErr) {
          logError(
            "bot",
            `[${chatId}] Could not notify user about retry failure: ${notifyErr instanceof Error ? notifyErr.message : notifyErr}`,
          );
        }
        return;
      }
    }
    recordMessageSettled();
    try {
      await sendChunked(
        last.channel,
        friendlyMessage(classified),
        last.replyToId,
      );
    } catch (notifyErr) {
      logError(
        "bot",
        `[${chatId}] Could not notify user about error: ${notifyErr instanceof Error ? notifyErr.message : notifyErr}`,
      );
    }
  }
}
