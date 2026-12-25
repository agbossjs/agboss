/**
 * #1664 acceptance: a rollup store that adds only some buckets of a histogram loses every run between a minute and a day, and its
 * p95 is wrong with no error. Its contract fails by the one case that writes them all.
 */
import { expect, it } from "vitest";
import { runContractFixtures } from "./fixture-runs.js";

it("#1664: a store that adds the first eight buckets and the last fails its contract", async () => {
  const run = await runContractFixtures(["reflection-few-buckets.contract-fixture.ts"]);

  expect(run.cases.length).toBeGreaterThan(1);
  expect(run.cases.filter(({ state }) => state === "fail").map(({ name }) => name)).toEqual([
    "a histogram adds every one of its buckets: the run's, the queue wait's and a node's",
  ]);
}, 120_000);
