/**
 * Where the holdout may run (#1468, decision 127): only on a protected, non-pull-request ref of a dedicated `release` or
 * `schedule` gate. `canRunHoldout` is evaluated before anything of the store is read, from the process's own environment
 * (never the project's `.env`): a laptop, a pull request, an unprotected ref or any other trigger is refused, and nothing is touched.
 */

/** The triggers of a gate that may run the holdout. */
const TRIGGERS: readonly string[] = ["release", "schedule"];

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "false" && value !== "0";

/** A pull or merge request: the code run there is not the project's own. */
function isPullRequest(env: NodeJS.ProcessEnv): boolean {
  return (
    env.GITHUB_EVENT_NAME === "pull_request" ||
    env.GITHUB_EVENT_NAME === "pull_request_target" ||
    isSet(env.GITHUB_HEAD_REF) ||
    env.CI_PIPELINE_SOURCE === "merge_request_event" ||
    isSet(env.CI_MERGE_REQUEST_IID)
  );
}

/** A protected branch, or a tag. */
const isProtectedRef = (env: NodeJS.ProcessEnv): boolean =>
  env.GITHUB_REF_PROTECTED === "true" ||
  env.GITHUB_REF_TYPE === "tag" ||
  env.CI_COMMIT_REF_PROTECTED === "true";

/** Whether this process may run a holdout for a gate of `trigger`: a trusted CI, no pull request, a protected ref. */
export const canRunHoldout = (trigger: string, env: NodeJS.ProcessEnv): boolean =>
  TRIGGERS.includes(trigger) && isSet(env.CI) && !isPullRequest(env) && isProtectedRef(env);
