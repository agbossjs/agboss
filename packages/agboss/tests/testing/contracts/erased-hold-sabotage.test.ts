/**
 * #1604: the lease contract's cases of an erased tree's marks bite on the erasure's own write. An in-memory lease store
 * whose `markErased` keeps the tree's framework hold (tests/fixtures/contracts/hold-kept-on-erasure.contract-fixture.ts,
 * in a vitest of its own) fails the two cases that erase a held tree, and nothing else; the core's own stores pass them.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { namesOf, runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "hold-kept-on-erasure.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

describe("#1604: a lease store whose erasure keeps the framework's hold fails the lease contract", () => {
  it("fails the two cases that erase a held tree, and only those", () => {
    expect(run.isFailed).toBe(true);
    expect(namesOf(run, FIXTURE, "fail")).toEqual([
      expect.stringMatching(/^#1604: an erased tree refuses every other mark/u),
      expect.stringMatching(/^#1604: markErased clears the framework's hold in its own write/u),
    ]);
    expect(namesOf(run, FIXTURE, "pass")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^#1604: an erased tree refuses an operator's pause for good/u),
        expect.stringMatching(/^#1458: pauseOf has no hold for a tree never held/u),
      ]),
    );
  });
});
