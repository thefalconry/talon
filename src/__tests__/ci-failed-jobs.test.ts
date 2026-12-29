/**
 * .github/scripts/failed-jobs.mjs — decides which failed CI jobs never got a
 * runner, and whether a run on main may be rerun because of them.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

type Result = { failed: object[]; noRunner: object[] };

// By URL, as the workflows load it: a plain script, so it has no types.
const SCRIPT = resolve(
  import.meta.dirname,
  "../../.github/scripts/failed-jobs.mjs",
);
const { failedJobs, shouldRerun } = (await import(
  pathToFileURL(SCRIPT).href
)) as {
  failedJobs: (
    github: unknown,
    run: { owner: string; repo: string; runId: number },
  ) => Promise<Result>;
  shouldRerun: (jobs: Result, attempt: number) => boolean;
};

type Job = {
  id: number;
  name: string;
  conclusion: string;
  runner_id?: number;
  steps?: unknown[];
};

const NO_RUNNER =
  "The job was not acquired by Runner of type hosted even after multiple attempts";

const lost = (id: number, name: string): Job => ({
  id,
  name,
  conclusion: "cancelled",
  runner_id: 0,
  steps: [],
});

function fakeGithub(jobs: Job[], annotations: Record<number, string[]> = {}) {
  const listAnnotations = vi.fn(
    async ({ check_run_id }: { check_run_id: number }) => ({
      data: (annotations[check_run_id] ?? []).map((message) => ({ message })),
    }),
  );
  return {
    paginate: async () => jobs,
    rest: {
      actions: { listJobsForWorkflowRun: {} },
      checks: { listAnnotations },
    },
  };
}

const classify = (jobs: Job[], annotations?: Record<number, string[]>) =>
  failedJobs(fakeGithub(jobs, annotations), {
    owner: "o",
    repo: "r",
    runId: 1,
  });

const names = (jobs: object[]) => jobs.map((j) => (j as Job).name);

describe("failedJobs", () => {
  it("separates a job that got no runner from a real failure", async () => {
    const result = await classify(
      [
        { id: 1, name: "Changes", conclusion: "success" },
        { id: 2, name: "Warden (macos-latest)", conclusion: "skipped" },
        {
          id: 3,
          name: "Tests (windows-latest, Node 24)",
          conclusion: "failure",
          runner_id: 7,
          steps: [{}],
        },
        lost(4, "Compile Smoke (macos-latest)"),
        {
          id: 5,
          name: "CI Status",
          conclusion: "failure",
          runner_id: 8,
          steps: [{}],
        },
      ],
      { 4: [NO_RUNNER, "macOS runners may experience longer queue times."] },
    );
    expect(names(result.failed)).toEqual(["Tests (windows-latest, Node 24)"]);
    expect(names(result.noRunner)).toEqual(["Compile Smoke (macos-latest)"]);
  });

  it("counts a queued job a person cancelled as failed", async () => {
    const result = await classify([lost(1, "Tests (macos-latest, Node 24)")], {
      1: ["The run was canceled by @someone."],
    });
    expect(names(result.failed)).toHaveLength(1);
    expect(result.noRunner).toHaveLength(0);
  });

  it("counts a job that was cancelled while running (a timeout) as failed", async () => {
    const result = await classify(
      [
        {
          id: 1,
          name: "Tests (macos-latest, Node 24)",
          conclusion: "cancelled",
          runner_id: 9,
          steps: [{}],
        },
      ],
      { 1: [NO_RUNNER] },
    );
    expect(result.failed).toHaveLength(1);
  });
});

describe("shouldRerun", () => {
  const job = { name: "x" };

  it("reruns only when nothing but missing runners failed", () => {
    expect(shouldRerun({ failed: [], noRunner: [job] }, 1)).toBe(true);
    expect(shouldRerun({ failed: [job], noRunner: [job] }, 1)).toBe(false);
    expect(shouldRerun({ failed: [], noRunner: [] }, 1)).toBe(false);
  });

  it("stops after the third attempt", () => {
    expect(shouldRerun({ failed: [], noRunner: [job] }, 2)).toBe(true);
    expect(shouldRerun({ failed: [], noRunner: [job] }, 3)).toBe(false);
  });
});
