/** Covers the defensive `home === undefined` guard in `scoredSample` (#1664). */
import { describe, expect, it, vi } from "vitest";
import type { ScoringInstance } from "../../src/reflection/scoring.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/reflection/score-request.js", () => ({
  boundsOf: () => ({ sampleRate: 1, from: new Date(0) }),
  homeOf: () => undefined,
  judgesOf: () => Promise.resolve([]),
  historyOf: () => {
    throw new Error("historyOf should not be called when home is undefined");
  },
}));

const { scoredSample } = await import("../../src/reflection/score-sample.js");

describe("scoredSample defensive home check (#1664)", () => {
  it("throws when judgesOf resolves without a matching workflow home", async () => {
    const instance = asFixture<ScoringInstance>({ clock: { now: () => new Date(0) } });

    await expect(
      scoredSample(instance, {
        tenantId: "acme",
        workflow: "ghost-workflow",
        maxSpendUsd: usd(1),
      }),
    ).rejects.toThrow("ghost-workflow is no workflow of the application");
  });
});
