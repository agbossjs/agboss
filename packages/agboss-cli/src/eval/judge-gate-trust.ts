import { JudgeGateTrigger, type Surface } from "@agboss/core/internal";

/**
 * What keeps the Judge Gate from running on content the signature did not cover, and from trusting a
 * verdict the working tree could have written (#871): pure, so each rule is tested on its own.
 */

/** The variables a CI system sets; any of them truthy means the run is not a person's own machine. */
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

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";

/**
 * The trigger of this run. Outside CI it is the person's own `Local` run, the only one that may reuse
 * a cached verdict. In CI it is never `Local`: GitHub's `schedule` and `release` events map to their
 * gates, and any other CI run is taken for a pull request — a change under review can write the cache
 * files, so none of them reads or writes the cache (`effectiveTtlOf` gives these a ttl of `0`).
 */
export function judgeGateTriggerOf(
  env: Readonly<Record<string, string | undefined>>,
): JudgeGateTrigger {
  if (!CI_VARIABLES.some((name) => isSet(env[name]))) return JudgeGateTrigger.Local;
  if (env.GITHUB_EVENT_NAME === "schedule") return JudgeGateTrigger.Schedule;
  if (env.GITHUB_EVENT_NAME === "release") return JudgeGateTrigger.Release;
  return JudgeGateTrigger.PullRequest;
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
