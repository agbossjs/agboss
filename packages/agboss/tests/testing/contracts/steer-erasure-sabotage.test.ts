/**
 * #1597: the lease contract runs the erasure's side of a pending directive (`LEASE_STEER_ERASURE_CASES`, #1529) and
 * it bites. An in-memory lease store whose `markErased` keeps the tree's directive
 * (tests/fixtures/contracts/steer-kept-on-erasure.contract-fixture.ts, in a vitest of its own) fails the two cases
 * that erase a steered tree, and nothing else; the core's own stores pass them
 * (tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { namesOf, runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "steer-kept-on-erasure.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

describe("#1597: a lease store whose erasure keeps the pending directive fails the lease contract", () => {
  it("fails the two cases that erase a steered tree, and only those", () => {
    expect(run.isFailed).toBe(true);
    expect(namesOf(run, FIXTURE, "fail")).toEqual([
      expect.stringMatching(
        /^#1529: an erasure blocking the owner refuses the steer .* markErased clears the pending directive$/u,
      ),
      expect.stringMatching(
        /^#1529: a steer on a tree with no fence row yet keeps the owner and thread it names .* its directive goes with markErased/u,
      ),
    ]);
    expect(namesOf(run, FIXTURE, "pass")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^#1529: an erasure of the owner the row keeps blocks a steer/u),
        expect.stringMatching(/^#1529: pendingSteerOf is empty for a tree never steered/u),
      ]),
    );
  });
});
