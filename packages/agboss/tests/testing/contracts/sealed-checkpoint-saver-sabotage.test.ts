/**
 * #1401: deliberately broken checkpoint savers fail `sealedCheckpointSaverContract`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "broken-sealed-checkpoint-saver.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

const failedIn = (suite: string): readonly string[] =>
  run.cases
    .filter((found) => found.suites[0] === suite && found.state === "fail")
    .map((found) => found.name);

describe("#1401: sealedCheckpointSaverContract catches broken savers", () => {
  it("fails when a saver strips the sealed envelope marker", () => {
    const failed = failedIn("sealed checkpoint saver contract (stripping-envelope)");
    expect(failed.some((name) => name.startsWith("round-trips sealed channel values"))).toBe(true);
    expect(failed.some((name) => name.startsWith("key rotation:"))).toBe(true);
  });

  it("fails when a saver leaks plaintext into stored metadata", () => {
    const failed = failedIn("sealed checkpoint saver contract (leaking-plaintext)");
    expect(failed.some((name) => name.startsWith("round-trips sealed channel values"))).toBe(true);
  });

  it("fails when a saver collapses checkpoint namespaces", () => {
    const failed = failedIn("sealed checkpoint saver contract (flat-namespace)");
    expect(
      failed.some((name) => name.startsWith("unsealed, malformed, and relocated envelopes")),
    ).toBe(true);
  });
});
