/**
 * #1318 acceptance: a history store that ignores the cutoff of a workflow (`@Workflow({ historyTtl })`) would keep
 * personal data past the time the workflow declares. Its contract fails, whether the store declares the support or not.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { runContractFixtures, type FixtureRun } from "./fixture-runs.js";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures(["history-one-cutoff.contract-fixture.ts"]);
}, 120_000);

const failedOf = (target: string): string[] =>
  run.cases
    .filter((found) => found.suites[0] === `execution history contract (${target})`)
    .filter((found) => found.state !== "pass")
    .map((found) => found.name);

const REMOVES_SOONER =
  "a workflow's own cutoff removes its ended records sooner, every tenant's; the other workflows keep the general cutoff";
const OWN_CUTOFF_EACH =
  "each workflow has its own cutoff, and a record that ended exactly at it stays";
const CHILD_BY_ROOT =
  "a child's records lie in its root's record: they go, and stay, by the root's workflow";

describe("#1318: a history store with one cutoff fails its contract", () => {
  it("undeclared: the missing declaration and each case that needs the cutoff, and nothing else", () => {
    expect(failedOf("one cutoff, undeclared")).toEqual([
      "the store's class declares sweepsByWorkflow: true in its static store",
      REMOVES_SOONER,
      OWN_CUTOFF_EACH,
      CHILD_BY_ROOT,
    ]);
  });

  it("declared but not done: a claim is not enough", () => {
    expect(failedOf("one cutoff, claiming more")).toEqual([
      REMOVES_SOONER,
      OWN_CUTOFF_EACH,
      CHILD_BY_ROOT,
    ]);
  });
});
