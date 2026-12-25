/** #1665 (review r2 N4): that nobody can run a variant's profile is proven by every worker alive, never by a queue that stands still. */
import { describe, expect, it } from "vitest";
import { mayRun, type VariantNeeds } from "../../src/application/canary.js";
import { variantAvailabilityOf } from "../../src/application/variant-availability.js";
import type { OwnBuild } from "../../src/app/own-build.js";
import type { QueuedOfVariant } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { LiveBuild } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const waiting = (over: Partial<QueuedOfVariant> = {}): QueuedOfVariant => ({
  experimentId: "e-1",
  variantId: "v-1",
  targetBuildId: undefined,
  targetProfile: "economy",
  isShadowDryRun: false,
  queued: 1,
  oldestQueuedAt: new Date(10),
  ...over,
});

/** A live build of `instances` workers, `canaryInstances` of them canaries; `without`: how many of each cannot run "economy". */
const live = (
  buildId: string,
  [instances, canaryInstances]: readonly [number, number],
  without?: readonly [number, number],
): LiveBuild => ({
  ...{ buildId, snapshotHash: `snapshot-${buildId}`, buildSequence: 1, instances, canaryInstances },
  ...(without === undefined
    ? {}
    : {
        unavailableProfiles: [
          { profile: "economy", instances: without[0], canaryInstances: without[1] },
        ],
      }),
});

const seeing = (builds: readonly LiveBuild[], isRegistered = true) =>
  asFixture<OwnBuild>({
    ref: isRegistered ? { buildId: "b-1" } : undefined,
    application: "shop",
    aliveSince: () => 0,
    records: { liveBuilds: () => Promise.resolve(builds) },
  });

const ECONOMY: VariantNeeds = { profile: "economy" };

describe("whether some worker alive may run a profile", () => {
  it.each([
    ["the only worker cannot", [live("b-1", [1, 0], [1, 0])], false],
    [
      "one of two never tried it: it is busy, or no root came to it",
      [live("b-1", [2, 0], [1, 0])],
      true,
    ],
    [
      "a worker of another build never tried it",
      [live("b-1", [1, 0], [1, 0]), live("b-2", [1, 0])],
      true,
    ],
    [
      "every worker of both builds cannot",
      [live("b-1", [1, 0], [1, 0]), live("b-2", [2, 0], [2, 0])],
      false,
    ],
    [
      "only a canary could: it takes nothing that is not pinned to it",
      [live("b-1", [2, 1], [1, 0])],
      false,
    ],
    ["a canary cannot, the primary beside it may", [live("b-1", [2, 1], [1, 1])], true],
    ["no worker is alive", [], false],
  ] as const)("when %s", async (_name, builds, expected) => {
    expect(await mayRun(seeing(builds), ECONOMY)).toBe(expected);
  });

  it("another profile's refusals say nothing of it", async () => {
    const own = seeing([live("b-1", [1, 0], [1, 0])]);
    expect(await mayRun(own, { profile: "terse" })).toBe(true);
  });

  it("pinned to a build too: its workers are asked alone, its canaries among them", async () => {
    const needs = { ...ECONOMY, buildId: "b-2" };
    expect(await mayRun(seeing([live("b-1", [3, 0]), live("b-2", [1, 1])]), needs)).toBe(true);
    expect(await mayRun(seeing([live("b-1", [3, 0]), live("b-2", [1, 1], [1, 1])]), needs)).toBe(
      false,
    );
    expect(await mayRun(seeing([live("b-1", [3, 0])]), needs)).toBe(false);
  });

  it("is taken for granted by an instance that sees no builds", async () => {
    expect(await mayRun(undefined, ECONOMY)).toBe(true);
    expect(await mayRun(seeing([], false), ECONOMY)).toBe(true);
  });
});

describe("whether a variant waits for a profile nobody can run", () => {
  function rig(may = false) {
    const state = { rows: [waiting()], may };
    const asked: VariantNeeds[] = [];
    const isUnavailable = variantAvailabilityOf({
      rootQueue: { queuedOfVariants: () => Promise.resolve(state.rows) },
      mayRun: (needs) => {
        asked.push(needs);
        return Promise.resolve(state.may);
      },
    });
    const ask = (variant: Partial<VariantNeeds> = ECONOMY) =>
      isUnavailable("e-1", { variantId: "v-1", weightBps: 100, status: "active", ...variant });
    return { state, asked, ask };
  }

  it("is so when its roots wait and every worker cannot", async () => {
    const { asked, ask } = rig();
    expect(await ask({ ...ECONOMY, buildId: "b-2" })).toBe(true);
    expect(asked).toEqual([{ profile: "economy", buildId: "b-2" }]);
  });

  it("is not so while a worker may run it, however long the same root is first", async () => {
    const { ask } = rig(true);
    expect(await ask()).toBe(false);
    expect(await ask()).toBe(false);
  });

  it.each([
    ["nothing of the variant waits", []],
    ["only shadows of it wait", [waiting({ isShadowDryRun: true })]],
    ["another variant's roots wait", [waiting({ variantId: "v-2" })]],
    ["another experiment's roots wait", [waiting({ experimentId: "e-2" })]],
  ])("is not said when %s", async (_name, rows) => {
    const { state, ask } = rig();
    state.rows = rows;
    expect(await ask()).toBe(false);
  });

  it("is not said of a variant with no profile: its build's workers are looked for", async () => {
    const { ask } = rig();
    expect(await ask({ profile: undefined })).toBe(false);
  });
});
