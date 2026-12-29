/**
 * Sub-agent tools — delegate work to isolated agents and talk to them.
 *
 * Two halves. The **parent** half (`spawn_agent`, `list_agents`,
 * `agent_status`, `wait_for_agent`, `send_to_agent`, `kill_agent`) is what a
 * chat turn — or an agent that is itself delegating — uses. The **agent**
 * half (`report_result`, `message_parent`, `check_inbox`) only works inside a
 * sub-agent run; called from a chat it is refused, because there is no parent
 * to report to.
 *
 * Talon owns the mechanism, not the backend: a sub-agent is an isolated
 * one-shot run, so this works identically on Claude, Codex, Kilo and
 * OpenCode, and a chat on one backend can spawn an agent on another.
 */

import { z } from "zod";
import type { ToolDefinition } from "../types.js";
import { chatIdSchema } from "../schemas.js";

/**
 * Background runs (cron query jobs, heartbeat) have no ambient chat, so the
 * gateway rejects spawn with "No active chat context" unless an explicit
 * chat_id is supplied. That chat becomes the agent's parent / wake-up target.
 */
const agentChatId = chatIdSchema
  .optional()
  .describe(
    "Parent chat for the agent (receives its report). Omit in chat mode. Required from cron/heartbeat runs, where there is no ambient chat.",
  );

const SPAWN_DESCRIPTION = `Delegate a self-contained piece of work to a sub-agent and keep working.

The agent runs isolated: its own backend, model, context window and tool
surface, no conversation history, only the brief you write. It reports back
by calling report_result, which wakes this chat with a system message
carrying its summary — you do NOT have to wait for it.

Write the brief as if to a capable colleague who knows nothing about this
conversation: the objective, the context they need, what "done" looks like,
and what to report. Everything they should know must be in the brief.

Good uses: research that would flood this context, a long build/test/verify
loop, several independent investigations at once, work that should run on a
different model than this chat.

Bad uses: anything needing a back-and-forth with the user, trivial work you
could do in one tool call, or work whose result you need in the next second
(spawning costs a model cold-start).

Backend and model default to the caller's (a sub-agent's own children
inherit its backend and model); pass them to put the agent somewhere else (e.g. a cheap model for a mechanical sweep, or a backend with
a bigger context window). Returns the agent id immediately.

There is no hard timeout unless you pass timeout_s (or the deployment sets
one): an agent runs until it reports, is killed, or goes quiet. A no-progress
watchdog pings an agent that has made no tool call or output for a while,
then tells you, then kills it. A killed, timed-out or stalled agent's report
still carries its last interim messages, progress notes and the files it
changed, so its work is not lost.

The spawn is refused when the backend it would run on has less plan headroom
left than the deployment's floor (agents.minHeadroomPct, default 25%) — an
agent started then is likely to hit the limit and return nothing. The error
gives the headroom and reset time; do the work yourself, wait, pick another
backend, or pass force: true if it really must run now. This applies to an
explicit backend or model too.

Agents of one chat share a blackboard (board_post / board_read) for findings,
claims and corrections, and take advisory leases (lease) on resources such as
a file or branch so two of them don't collide; leases free themselves when the
holder settles.

This is the ONLY way to delegate that survives your turn. Don't use any
in-turn subagent tool your harness may provide for work like this.`;

export const agentTools: ToolDefinition[] = [
  {
    name: "spawn_agent",
    description: SPAWN_DESCRIPTION,
    schema: {
      brief: z
        .string()
        .min(1)
        .describe(
          "The full instructions for the agent. Self-contained: it has no history, only this.",
        ),
      label: z
        .string()
        .min(1)
        .max(48)
        .describe(
          "Short content-free name for listings and logs (e.g. 'pr-triage', 'docs-audit'). Never message content.",
        ),
      backend: z
        .string()
        .optional()
        .describe(
          "Backend id to run on. Unset = inherit: an agent's children run on its own backend and model; a chat's spawns start from the chat's backend (and may be routed to one with more headroom). Must have a background capability and, when the deployment sets agents.allowedBackends, be on that list.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          "Model id on the chosen backend. Unset = the parent agent's model when the backend is inherited from one, else that backend's default model. Call list_models for valid ids.",
        ),
      effort: z
        .enum(["minimal", "low", "medium", "high", "xhigh"])
        .optional()
        .describe(
          "Reasoning effort, where the backend has that knob (Claude, Codex). Ignored elsewhere.",
        ),
      timeout_s: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Optional hard wall-clock cap in seconds (min 30). Unset = no cap unless the deployment sets agents.defaultTimeoutMs; agents.maxTimeoutMs, when set, caps every run. Stalled agents are ended by the no-progress watchdog regardless. On timeout the agent is aborted and you are told, with what it had done so far.",
        ),
      preflight: z
        .boolean()
        .optional()
        .describe(
          "Tell the agent to run the pre-flight lane (`npm run preflight` / run_preflight) before every git push and push only on green. Default: on when the brief mentions a PR, off otherwise.",
        ),
      force: z
        .boolean()
        .optional()
        .describe(
          "Spawn even when the target backend's plan headroom is below the deployment's floor (agents.minHeadroomPct), or its circuit breaker is open (a success then closes the breaker). Default false. Only when the work cannot wait for the reset.",
        ),
      chat_id: agentChatId,
    },
    execute: (params, bridge) => bridge("spawn_agent", params),
    tag: "agents",
  },

  {
    name: "list_agents",
    description:
      "List this chat's sub-agents (descendants included) with their state, backend, model, age and whether a result is available. By default only live agents and those settled in the last 6 hours; older ones are counted, not listed.",
    schema: {
      include_all: z
        .boolean()
        .optional()
        .describe(
          "List every agent this chat ever spawned, however long ago it settled. Default false.",
        ),
      since_hours: z
        .number()
        .positive()
        .optional()
        .describe(
          "Show agents settled within this many hours, besides the live ones (default 6).",
        ),
    },
    execute: (params, bridge) => bridge("list_agents", params),
    tag: "agents",
  },

  {
    name: "agent_status",
    description:
      "Full status of one sub-agent: state, backend/model, timings, inbox depth, children, and its result or error once it has settled.",
    schema: {
      agent_id: z.string().describe("Agent id returned by spawn_agent"),
    },
    execute: (params, bridge) => bridge("agent_status", params),
    tag: "agents",
  },

  {
    name: "wait_for_agent",
    description:
      "Block until one agent settles, or until the timeout — whichever comes first. This is a convenience for short waits only: the primary completion channel is the wake-up message the agent's report triggers, which arrives whether or not anyone is waiting. Prefer finishing your turn and letting the report wake you; use this only when the very next thing you do depends on the answer.",
    schema: {
      agent_id: z.string().describe("Agent id to wait on"),
      timeout_s: z
        .number()
        .int()
        .positive()
        .max(120)
        .optional()
        .describe(
          "Seconds to wait (default 60, max 120). Returns the current state on timeout.",
        ),
    },
    execute: (params, bridge) => bridge("wait_for_agent", params),
    tag: "agents",
  },

  {
    name: "send_to_agent",
    description:
      "Put an instruction in a running agent's inbox. The agent sees it the next time it calls check_inbox — this is not an interrupt, so do not expect an immediate change of course.",
    schema: {
      agent_id: z.string().describe("Agent id to message"),
      text: z.string().min(1).describe("The instruction or context to send"),
    },
    execute: (params, bridge) => bridge("send_to_agent", params),
    tag: "agents",
  },

  {
    name: "kill_agent",
    description:
      "Abort a running agent. It settles as 'killed' and you are still told — with whatever it had reported before it died.",
    schema: {
      agent_id: z.string().describe("Agent id to abort"),
    },
    execute: (params, bridge) => bridge("kill_agent", params),
    tag: "agents",
  },

  // ── Agent-side: only valid inside a sub-agent run ─────────────────────────

  {
    name: "report_result",
    description:
      "Sub-agents only. Report your result to whoever spawned you. Call this exactly once, when you are done — it is the ONLY channel your result reaches your parent through. Reporting a failure with what you tried is a valid result; silence is not. Calling this outside a sub-agent run is an error.",
    schema: {
      summary: z
        .string()
        .min(1)
        .describe(
          "A few sentences your parent can act on: what you found or did.",
        ),
      details: z
        .string()
        .optional()
        .describe("Optional evidence: paths, commands, numbers, excerpts."),
    },
    execute: (params, bridge) => bridge("report_result", params),
    tag: "agents",
  },

  {
    name: "message_parent",
    description:
      "Sub-agents only. Send an interim note to whoever spawned you — a finding worth acting on now, a question, or a heads-up. It wakes them, so use it sparingly. It does not end your run and does not count as your result.",
    schema: {
      text: z.string().min(1).describe("The note to send"),
    },
    execute: (params, bridge) => bridge("message_parent", params),
    tag: "agents",
  },

  {
    name: "list_peers",
    description:
      'Sub-agents only. List the other live agents you can message with message_peer — id, label, how they relate to you and what each is working on. Default scope "siblings": the agents your parent spawned alongside you. Scope "tree": every live agent working for the same chat — your parent, children, siblings and cousins. Call it before assuming you are working alone.',
    schema: {
      scope: z
        .enum(["siblings", "tree"])
        .optional()
        .describe(
          'Which agents to list: "siblings" (default) or the whole "tree" under your chat.',
        ),
    },
    execute: (params, bridge) => bridge("list_peers", params),
    tag: "agents",
  },

  {
    name: "message_peer",
    description:
      "Sub-agents only. Send a note straight to any live agent in your tree — a sibling, your parent agent, a child, or a cousin working for the same chat — by id or label, without routing it through anyone. Use it when you find something that changes another agent's work: a shared fact, a dead end worth not repeating, a correction to something you sent earlier. It sees the note at its next check_inbox, so it is not an interrupt. Agents working for another chat are never reachable. This does not end your run and does not replace report_result.",
    schema: {
      agent_id: z
        .string()
        .describe(
          "Target agent id (or its exact label, when no other live agent in your tree shares it), from list_peers",
        ),
      text: z.string().min(1).describe("What the agent needs to know"),
    },
    execute: (params, bridge) => bridge("message_peer", params),
    tag: "agents",
  },

  {
    name: "check_inbox",
    description:
      "Sub-agents only. Drain anything sent to you — instructions from your parent, and notes from peer agents working alongside you. Each message names its sender. Messages are delivered no other way, so check at milestones: after a phase of work, before a long operation, and before you report.",
    schema: {},
    execute: (_params, bridge) => bridge("check_inbox", {}),
    tag: "agents",
  },
];

/**
 * The pre-flight lane tool. Its own list so it can be appended at the END of
 * ALL_TOOLS (the prompt-cache prefix) rather than beside the agent family.
 */
export const preflightTools: ToolDefinition[] = [
  {
    name: "run_preflight",
    description:
      "Run the pre-flight lane (`npm run preflight`: typecheck, lint, format, architecture/knip/ratchet gates, the unit tests touched by your diff, gitleaks) in a talon checkout on the daemon host and get its verdict. Run it before every `git push` on a PR branch and push only when it is GREEN; a RED result lists each failing step with the tail of its log. Takes a few minutes (hard cap 10). Needs node_modules in the checkout: make worktrees with `node scripts/worktree.mjs add <path> <branch>` (hardlinked shared install, ~0 extra disk) rather than `npm ci`.",
    schema: {
      cwd: z
        .string()
        .optional()
        .describe(
          "Path inside the checkout to check (its git root is used), e.g. /tmp/fix-foo. Defaults to the workspace.",
        ),
    },
    execute: (params, bridge) => bridge("run_preflight", params),
    tag: "agents",
  },
];

/**
 * Blackboard and lease tools — their own list so they are appended at the END
 * of ALL_TOOLS (the prompt-cache prefix).
 */
export const boardTools: ToolDefinition[] = [
  {
    name: "board_post",
    description:
      'Sub-agents only. Append a note to the blackboard shared by every agent working for your chat — visible to all of them via board_read, never to another chat\'s agents. Use it for what peers should not rediscover: a finding, a claim ("I am doing X"), a correction of something posted earlier, or a question. Entries are append-only, ≤4 KB, and rate-limited per agent; the board keeps the newest 200.',
    schema: {
      topic: z
        .string()
        .min(1)
        .describe("What it is about, e.g. a file or subsystem"),
      kind: z
        .enum(["finding", "claim", "correction", "question"])
        .describe("The sort of note"),
      text: z.string().min(1).describe("The note (max 4 KB)"),
    },
    execute: (params, bridge) => bridge("board_post", params),
    tag: "agents",
  },

  {
    name: "board_read",
    description:
      "Sub-agents only. Read the blackboard entries visible in your chat's agent tree, oldest first, each with its author. Optionally only one topic, or only entries after since_id (use the last id you saw).",
    schema: {
      topic: z.string().optional().describe("Only entries on this topic"),
      since_id: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Only entries with a higher id"),
    },
    execute: (params, bridge) => bridge("board_read", params),
    tag: "agents",
  },

  {
    name: "lease",
    description:
      "Sub-agents only. Advisory lock on a named resource (a file, branch, port…) within your chat's agent tree. acquire is refused with {held_by, expires_in} if another live agent holds it; the lease expires after ttl_s (max 1800) and is released automatically when you settle. Nothing is enforced — it only tells peers to keep off. release frees yours early; list shows live leases.",
    schema: {
      op: z.enum(["acquire", "release", "list"]).describe("What to do"),
      resource: z
        .string()
        .optional()
        .describe("Resource name (required for acquire and release)"),
      ttl_s: z
        .number()
        .int()
        .positive()
        .max(1800)
        .optional()
        .describe("Seconds to hold it (acquire; default 600, max 1800)"),
    },
    execute: (params, bridge) => bridge("lease", params),
    tag: "agents",
  },
];
