import { JudgeGateTrigger, type Surface } from "@agboss/core/internal";

/**
 * What keeps the Judge Gate from running on content the signature did not cover, and from trusting a
 * verdict the working tree could have written (#871): pure, so each rule is tested on its own.
 */

/** The variables a CI system sets; any of them set forces a non-local run, a terminal or not. */
const CI_VARIABLES = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "TF_BUILD",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "DRONE",
  "TRAVIS",
];

/** Whether the process is run by a CI system: any variable of `CI_VARIABLES` set. */
export const isCiEnvironment = (env: Readonly<Record<string, string | undefined>>): boolean =>
  CI_VARIABLES.some((name) => isSet(env[name]));

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";

/**
 * The trigger of this run, failing closed. Only a person's own run is `Local` — the one trigger that
 * may reuse a cached verdict — and only with `--trigger local` on a terminal (stdin is a TTY) with no
 * CI variable set. The opt-in is the option alone: an environment variable could come from the project's
 * `.env`, which a change under review can write. Anything else, an unknown CI included, is `PullRequest`:
 * no cache is read or written (`effectiveTtlOf` gives it a ttl of `0`). GitHub's `schedule` and `release`
 * events map to their gates.
 */
export function judgeGateTriggerOf(run: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdinIsTTY: boolean | undefined;
  readonly trigger: string | undefined;
}): JudgeGateTrigger {
  const { env } = run;
  if (env.GITHUB_EVENT_NAME === "schedule") return JudgeGateTrigger.Schedule;
  if (env.GITHUB_EVENT_NAME === "release") return JudgeGateTrigger.Release;
  const isCi = CI_VARIABLES.some((name) => isSet(env[name]));
  return run.trigger === "local" && run.stdinIsTTY === true && !isCi
    ? JudgeGateTrigger.Local
    : JudgeGateTrigger.PullRequest;
}

/**
 * The trigger `--affected` decides by, failing closed (#863): `judgeGateTriggerOf`, except that a run in any
 * CI that is not known to be a pull request is a whole run (`Protected`) — a push, a merge queue, a branch
 * GitHub says is protected, a CI with no event name — so no baseline can talk a protected gate out of running.
 * Only `pull_request` on GitHub, or a person's own local run, may select.
 */
export function affectedTriggerOf(
  env: Readonly<Record<string, string | undefined>>,
  trigger: JudgeGateTrigger,
): JudgeGateTrigger {
  if (isSet(env.GITHUB_REF_PROTECTED) || env.GITHUB_EVENT_NAME === "merge_group")
    return JudgeGateTrigger.Protected;
  const isCi = CI_VARIABLES.some((name) => isSet(env[name]));
  if (isCi && env.GITHUB_EVENT_NAME !== "pull_request") {
    return trigger === JudgeGateTrigger.Release || trigger === JudgeGateTrigger.Schedule
      ? trigger
      : JudgeGateTrigger.Protected;
  }
  return trigger;
}

/** The part of a judge's surface that the fixtures are: absent when the judge has no fixtures file. */
export const fixturesPartOf = (surface: Surface | undefined): string | undefined =>
  surface?.parts.fixtures;

/**
 * The judges whose fixtures the suites do not agree on: the same judge is one item of the ledger and one
 * signature, so a project in which two suites keep different fixture files for it has no single signed
 * set of fixtures to gate against.
 */
export function judgesWithConflictingFixtures(surfaces: readonly Surface[]): readonly string[] {
  const seen = new Map<string, string | undefined>();
  const conflicting = new Set<string>();
  for (const one of surfaces) {
    if (!one.itemId.startsWith("judge:")) continue;
    const part = fixturesPartOf(one);
    if (seen.has(one.itemId) && seen.get(one.itemId) !== part) conflicting.add(one.itemId);
    seen.set(one.itemId, part);
  }
  return [...conflicting].map((id) => id.slice("judge:".length));
}
