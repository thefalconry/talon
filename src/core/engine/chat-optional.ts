/**
 * Actions that use the calling chat when there is one but work without it.
 *
 * Unlike the chat-free set (mesh, send_via, backup), these still route by
 * chat in a normal turn: the shell and file tools follow the chat's
 * teleport, and `plan_usage` / `list_models` lead with the chat's backend.
 * A background run (heartbeat, cron job, sub-agent) has no chat, so for it
 * they run on the daemon host with the default backend instead of failing
 * with "No active chat context". An explicit `chat_id` still wins.
 *
 * Nothing that reads or writes one chat's data belongs here: history,
 * triggers, cron, goals, memory and sends must name their chat.
 */
const CHAT_OPTIONAL_ACTIONS: ReadonlySet<string> = new Set([
  "native_bash",
  "native_read",
  "native_write",
  "native_edit",
  "native_glob",
  "native_search",
  "fetch_url",
  "list_backends",
  "list_models",
  "plan_usage",
  "list_scripts",
  "run_script",
  "list_skills",
  "find_skills",
  "read_skill",
]);

/** True when a run with no chat of its own may call the action. */
export function isChatOptionalAction(action: string): boolean {
  return CHAT_OPTIONAL_ACTIONS.has(action);
}
