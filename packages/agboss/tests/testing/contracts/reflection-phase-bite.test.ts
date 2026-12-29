/**
 * #1609: a rollup store whose phase column is narrower than the longest phase takes two pauses of a run for one (or refuses the
 * write). Its contract fails by the one case that writes full-length names.
 */
import { expect, it } from "vitest";
import { runContractFixtures } from "./fixture-runs.js";

it("#1609: a store that keeps 64 characters of a phase fails its contract", async () => {
  const run = await runContractFixtures(["reflection-short-phase.contract-fixture.ts"]);

  expect(run.cases.length).toBeGreaterThan(1);
  expect(run.cases.filter(({ state }) => state === "fail").map(({ name }) => name)).toEqual([
    "a pause's phase keeps its whole name, up to 64 characters after the colon: two that differ in the last one count apart, each once",
  ]);
}, 120_000);
