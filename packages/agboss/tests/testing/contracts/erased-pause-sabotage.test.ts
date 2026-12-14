/**
 * #1604: the lease contract's cases of an erased tree's marks (`LEASE_ERASED_MARK_CASES`) bite. An in-memory lease
 * store whose `requestPause` writes the operator's reason onto an erased tree
 * (tests/fixtures/contracts/pause-written-after-erasure.contract-fixture.ts, in a vitest of its own) fails the pause's
 * case, and nothing else; the core's own stores pass it (tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { namesOf, runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "pause-written-after-erasure.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

describe("#1604: a lease store whose pause writes its reason onto an erased tree fails the lease contract", () => {
  it("fails the erased pause's case, and only it", () => {
    expect(run.isFailed).toBe(true);
    expect(namesOf(run, FIXTURE, "fail")).toEqual([
      expect.stringMatching(/^#1604: an erased tree refuses an operator's pause for good/u),
    ]);
    expect(namesOf(run, FIXTURE, "pass")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^#1604: an erased tree refuses every other mark/u),
        expect.stringMatching(/^#1341c: pauseOf is empty for a tree never paused/u),
      ]),
    );
  });
});
