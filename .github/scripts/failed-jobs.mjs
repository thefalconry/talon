// Splits a workflow run's failed jobs into real failures and jobs GitHub
// never gave a runner.
//
// When hosted capacity runs out (macOS, in practice) a job sits in the queue
// for 15 to 25 minutes and is then dropped: conclusion "cancelled", no runner,
// no steps, and the annotation matched below. Nothing of ours ran, so it says
// nothing about the commit. The annotation is what tells it apart from a job
// a person cancelled while it was still queued.
//
// Used through actions/github-script by ci.yml (ci-alert) and
// rerun-no-runner.yml.

const NO_RUNNER = /was not acquired by Runner/i;

/** Report on other jobs' results, so their own failure is never the cause. */
const REPORTERS = new Set(["CI Status", "CI Alert (main)"]);

/** Reruns allowed per run: attempts 1 and 2 may be retried, 3 is final. */
export const MAX_ATTEMPTS = 3;

/** @returns {Promise<{ failed: object[], noRunner: object[] }>} */
export async function failedJobs(github, { owner, repo, runId }) {
  const jobs = await github.paginate(
    github.rest.actions.listJobsForWorkflowRun,
    { owner, repo, run_id: runId, filter: "latest", per_page: 100 },
  );
  const failed = [];
  const noRunner = [];
  for (const job of jobs) {
    if (!["failure", "timed_out", "cancelled"].includes(job.conclusion)) {
      continue;
    }
    if (REPORTERS.has(job.name)) continue;
    const neverRan =
      job.conclusion === "cancelled" &&
      !job.runner_id &&
      (job.steps ?? []).length === 0;
    if (neverRan) {
      // A job's id is also its check run's id.
      const { data } = await github.rest.checks.listAnnotations({
        owner,
        repo,
        check_run_id: job.id,
      });
      if (data.some((a) => NO_RUNNER.test(a.message ?? ""))) {
        noRunner.push(job);
        continue;
      }
    }
    failed.push(job);
  }
  return { failed, noRunner };
}

/**
 * Rerun only when every failed job is one that never got a runner. One real
 * failure and the run stays as it is: a rerun must never turn a broken test
 * green by luck.
 */
export function shouldRerun({ failed, noRunner }, attempt) {
  return failed.length === 0 && noRunner.length > 0 && attempt < MAX_ATTEMPTS;
}
