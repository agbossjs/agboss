/** #1609: a record store that lets a late clock move a thread's activity back fails its contract by the one case that says so. */
import { expect, it } from "vitest";
import { runContractFixtures } from "./fixture-runs.js";

it("#1609: a store that moves a thread's activity back fails its contract", async () => {
  const run = await runContractFixtures(["record-backdating-activity.contract-fixture.ts"]);

  expect(run.cases.length).toBeGreaterThan(1);
  expect(run.cases.filter(({ state }) => state === "fail").map(({ name }) => name)).toEqual([
    "a thread's activity never moves back: a write by a clock that is behind leaves the newer one, and the thread stays (1609)",
  ]);
}, 120_000);
