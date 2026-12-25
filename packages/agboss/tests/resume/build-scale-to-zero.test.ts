import { describe, expect, it } from "vitest";
import { isLeftAsleep } from "../../src/application/build-scale-to-zero.js";
import {
  deploymentOf,
  type ApplicationDeploymentOptions,
} from "../../src/application/deployment.js";
import type { BuildRef } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";

/** #1465, #786: the scale-to-zero rule of the builds look, over facts a test gives. */

const NOW = 1_000_000;
const ref = (buildSequence: number): BuildRef => ({
  buildId: `b-${String(buildSequence)}`,
  snapshotHash: `h-${String(buildSequence)}`,
  buildSequence,
});
const listed = (buildSequence: number, registeredAt = 0) => ({
  ...ref(buildSequence),
  registeredAt,
});
const live = (buildSequence: number) => ({
  ...ref(buildSequence),
  instances: 1,
  canaryInstances: 0,
});

const facts = (
  options: ApplicationDeploymentOptions,
  over: Partial<Parameters<typeof isLeftAsleep>[0]> = {},
) => ({
  deployment: deploymentOf(options),
  builds: [listed(1), listed(2), listed(3, NOW - seconds(10))],
  live: [],
  own: { buildId: "b-3" },
  now: NOW,
  ...over,
});

describe("what the look leaves alone for an application that scales to zero", () => {
  it("is nothing when the application does not scale to zero", () => {
    expect(isLeftAsleep(facts({}), ref(3))).toBe(false);
    expect(isLeftAsleep(facts({}), ref(1))).toBe(false);
    expect(isLeftAsleep(facts({ allowScaledToZeroOlderBuilds: true }), ref(1))).toBe(false);
  });

  it("is what rests under the highest registered build while no instance at or above its rank is alive", () => {
    const scale = { scaleToZero: true };
    expect(isLeftAsleep(facts(scale), ref(3))).toBe(true);
    expect(isLeftAsleep(facts(scale, { live: [live(1), live(2)] }), ref(3))).toBe(true);
    // a live instance at its rank, or above it, is not asleep: the look holds on the ordinary rule
    expect(isLeftAsleep(facts(scale, { live: [live(3)] }), ref(3))).toBe(false);
    expect(isLeftAsleep(facts(scale, { live: [live(4)] }), ref(3))).toBe(false);
  });

  it("counts a rank above the highest registered as the highest", () => {
    expect(isLeftAsleep(facts({ scaleToZero: true }), ref(9))).toBe(true);
  });

  it("is what an older build left, for the liveness TTL after the build that looks registered", () => {
    const scale = { scaleToZero: true };
    // registered 10 s ago, the TTL is 150 s
    expect(isLeftAsleep(facts(scale), ref(2))).toBe(true);
    expect(isLeftAsleep(facts(scale), ref(1))).toBe(true);
    // 149 s, still inside; 150 s, out
    expect(
      isLeftAsleep(facts(scale, { builds: [listed(1), listed(3, NOW - seconds(149))] }), ref(1)),
    ).toBe(true);
    expect(
      isLeftAsleep(facts(scale, { builds: [listed(1), listed(3, NOW - seconds(150))] }), ref(1)),
    ).toBe(false);
  });

  it("follows the TTL the deployment sets", () => {
    const scale = { scaleToZero: true, livenessTtl: seconds(10) };
    expect(isLeftAsleep(facts(scale), ref(1))).toBe(false);
    expect(isLeftAsleep(facts({ ...scale, livenessTtl: seconds(11) }), ref(1))).toBe(true);
  });

  it("is every older build's execution when older builds may be woken, whatever the registration's age", () => {
    const options = { scaleToZero: true, allowScaledToZeroOlderBuilds: true };
    expect(isLeftAsleep(facts(options, { builds: [listed(1), listed(3, 0)] }), ref(1))).toBe(true);
  });

  it("holds when the build that looks is not listed: no proof of a wait", () => {
    expect(
      isLeftAsleep(facts({ scaleToZero: true }, { own: { buildId: "unknown" } }), ref(1)),
    ).toBe(false);
  });
});
