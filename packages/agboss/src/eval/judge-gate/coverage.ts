import { JudgeFixtureKind, type JudgeFixture } from "./fixtures.js";
import { JUDGE_GATE_TOLERANCES, type JudgeGateProblem, type JudgeGateProfile } from "./gate.js";

/**
 * `[judge.unapproved-fixtures]` (#871, #1464): a model `@Judge` an eval case uses needs approved
 * `mustPass`, `mustFail` and `adversarial` fixtures — as many of each as the profile asks. "Approved"
 * is the judge item's state in the ledger (#1467): its surface holds the fixtures' digest, so a fixture
 * edited, added or removed since the signature is stale until it is signed again. Pure: the caller
 * gives the state it derived.
 */

/** What the caller knows of the judge. */
export interface JudgeFixtureStanding {
  readonly judge: string;
  /** Whether the ledger holds a current signature for the judge's surface; `undefined` where signing is not initialised. */
  readonly isApproved: boolean | undefined;
  readonly fixtures: readonly JudgeFixture[];
}

const KINDS = Object.values(JudgeFixtureKind);

/** The problems of one judge's fixtures; none when it may be gated. */
export function unapprovedFixtureProblems(
  standing: JudgeFixtureStanding,
  profile: JudgeGateProfile,
): readonly JudgeGateProblem[] {
  const need = JUDGE_GATE_TOLERANCES[profile].fixturesPerKind;
  const lacking = KINDS.flatMap((kind) => {
    const have = standing.fixtures.filter((one) => one.kind === kind).length;
    return have >= need ? [] : [`${String(have)} of ${String(need)} ${kind}`];
  });
  const problems: JudgeGateProblem[] = [];
  if (lacking.length > 0)
    problems.push({
      code: "judge.unapproved-fixtures",
      message: `judge ${standing.judge} has too few fixtures: ${lacking.join(", ")} — agboss eval seed-judge ${standing.judge}, then eval approve --judge ${standing.judge}`,
    });
  if (standing.isApproved === false)
    problems.push({
      code: "judge.unapproved-fixtures",
      message: `judge ${standing.judge} and its fixtures are not signed in their current form — agboss eval approve --judge ${standing.judge}`,
    });
  return problems;
}
