/** #1665 AC1, AC4: creating, reweighting, aborting and promoting an experiment through compare-and-set writes. */
import { beforeEach, describe, expect, it } from "vitest";
import {
  ExperimentConflictError,
  ExperimentInvalidError,
  ExperimentInvalidWeightsError,
  ExperimentNotFoundError,
  ExperimentStateError,
  ExperimentTooManyVariantsError,
} from "../../src/experiments/errors.js";
import { UNMONITORED, type Monitored } from "../../src/experiments/monitored.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { weightsOfRing } from "../../src/experiments/slot-ring.js";
import {
  ExperimentMode,
  PromotionMode,
  type CreateExperimentInput,
} from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import type { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { days, hours, type Milliseconds } from "../../src/units/index.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");

const profiles = (weights: Record<string, number>): CreateExperimentInput => ({
  name: "models",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "base" },
  variants: Object.entries(weights).map(([variantId, weightBps]) => ({
    variantId,
    profile: variantId,
    weightBps,
  })),
});

interface World {
  readonly repository: ExperimentRepository;
  readonly released: [string, string | undefined][];
  readonly service: ExperimentService;
  now: Date;
}

function world(): World {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const released: [string, string | undefined][] = [];
  const state = { ids: 0, now: NOW };
  const service = new ExperimentService({
    repository,
    now: () => state.now,
    newId: () => `exp-${String((state.ids += 1))}`,
    release: (experimentId, variantId) => {
      released.push([experimentId, variantId]);
      return Promise.resolve(0);
    },
  });
  return {
    repository,
    released,
    service,
    get now() {
      return state.now;
    },
    set now(value: Date) {
      state.now = value;
    },
  };
}

let w: World;
beforeEach(() => {
  w = world();
});

describe("create", () => {
  it("keeps an active experiment with the ring of its weights, a salt and version 1", async () => {
    const record = await w.service.create(profiles({ a: 1_000, b: 500 }));

    expect(record).toMatchObject({
      experimentId: "exp-1",
      status: "active",
      version: 1,
      stickyBy: "thread",
      createdAt: NOW,
    });
    expect(weightsOfRing(record.slotMap)).toEqual({ a: 1_000, b: 500 });
    expect(record.variants.map((variant) => variant.status)).toEqual(["active", "active"]);
    expect(await w.repository.find("exp-1")).toEqual(record);
  });

  it("keeps on the record how long it stays once ended: its own ttl, else the application's, else 30 days", async () => {
    const made = (ttl?: Milliseconds, own?: Milliseconds) =>
      new ExperimentService({
        repository: w.repository,
        now: () => NOW,
        newId: () => `ttl-${String(ttl)}-${String(own)}`,
        release: () => Promise.resolve(0),
        ttl,
      }).create({ ...profiles({ a: 100 }), ...(own === undefined ? {} : { ttl: own }) });

    expect((await made(days(7), days(2))).ttl).toBe(days(2));
    expect((await made(days(7))).ttl).toBe(days(7));
    expect((await made()).ttl).toBe(days(30));
  });

  it("refuses the input that names no experiment, each by its own error", async () => {
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`v${String(at)}`, 10]));
    await expect(w.service.create(profiles(nine))).rejects.toBeInstanceOf(
      ExperimentTooManyVariantsError,
    );
    await expect(w.service.create(profiles({ a: 15 }))).rejects.toBeInstanceOf(
      ExperimentInvalidWeightsError,
    );
    await expect(w.service.create(profiles({ a: 6_000, b: 5_000 }))).rejects.toBeInstanceOf(
      ExperimentInvalidWeightsError,
    );
    await expect(w.service.create(profiles({}))).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(w.service.create(profiles({ control: 100 }))).rejects.toBeInstanceOf(
      ExperimentInvalidError,
    );
    await expect(w.service.create({ ...profiles({ a: 100 }), name: " " })).rejects.toBeInstanceOf(
      ExperimentInvalidError,
    );
    await expect(
      w.service.create({
        ...profiles({ a: 100 }),
        variants: [
          { variantId: "a", weightBps: 10 },
          { variantId: "a", weightBps: 10 },
        ],
      }),
    ).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(w.service.create({ ...profiles({ a: 100 }), control: {} })).rejects.toBeInstanceOf(
      ExperimentInvalidError,
    );
  });

  it("a build split needs a build for control and for each variant", async () => {
    const split = (
      control: object,
      variants: { variantId: string; buildId?: string; weightBps: number }[],
    ) => w.service.create({ ...profiles({}), mode: ExperimentMode.BuildSplit, control, variants });

    await expect(
      split({ buildId: "v1" }, [{ variantId: "v2", weightBps: 100 }]),
    ).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(
      split({}, [{ variantId: "v2", buildId: "v2", weightBps: 100 }]),
    ).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(
      split({ buildId: "v1" }, [{ variantId: "v2", buildId: "v2", weightBps: 100 }]),
    ).resolves.toMatchObject({ mode: "build-split" });
  });

  it("a shadow mirror's rates are independent: each 10..10 000, no sum limit, and no ring", async () => {
    const record = await w.service.create({
      ...profiles({ s1: 10_000, s2: 10_000, s3: 500 }),
      mode: ExperimentMode.ShadowMirror,
    });

    expect(record.slotMap.every((owner) => owner === "control")).toBe(true);
    expect(record.variants.map((variant) => variant.weightBps)).toEqual([10_000, 10_000, 500]);
    await expect(
      w.service.create({ ...profiles({ s1: 15 }), mode: ExperimentMode.ShadowMirror }),
    ).rejects.toBeInstanceOf(ExperimentInvalidWeightsError);
  });
});

describe("reweight (#1665 AC1)", () => {
  it("moves slots to and from control only, adds a variant and keeps an untouched one's slots", async () => {
    const created = await w.service.create(profiles({ a: 1_000, b: 1_000, c: 500 }));

    const next = await w.service.reweight("exp-1", {
      weights: { a: 2_500 },
      addVariants: [{ variantId: "d", profile: "d", weightBps: 500 }],
    });

    expect(next.version).toBe(2);
    expect(weightsOfRing(next.slotMap)).toEqual({ a: 2_500, b: 1_000, c: 500, d: 500 });
    expect(next.variants.map((variant) => [variant.variantId, variant.weightBps])).toEqual([
      ["a", 2_500],
      ["b", 1_000],
      ["c", 500],
      ["d", 500],
    ]);
    created.slotMap.forEach((owner, slot) => {
      if (owner === "b") expect(next.slotMap[slot]).toBe("b");
    });
  });

  it("refuses weights that do not fit, an unknown or an aborted variant, and a ninth variant", async () => {
    await w.service.create(profiles({ a: 6_000, b: 1_000 }));
    await w.service.abortVariant("exp-1", "b", "operator");

    await expect(w.service.reweight("exp-1", { weights: { a: 10_010 } })).rejects.toBeInstanceOf(
      ExperimentInvalidWeightsError,
    );
    await expect(w.service.reweight("exp-1", { weights: { zz: 10 } })).rejects.toBeInstanceOf(
      ExperimentNotFoundError,
    );
    await expect(w.service.reweight("exp-1", { weights: { b: 100 } })).rejects.toBeInstanceOf(
      ExperimentStateError,
    );
    await expect(w.service.reweight("exp-9", { weights: { a: 10 } })).rejects.toBeInstanceOf(
      ExperimentNotFoundError,
    );
    await expect(
      w.service.reweight("exp-1", {
        addVariants: Array.from({ length: 8 }, (_, at) => ({
          variantId: `n${String(at)}`,
          profile: "p",
          weightBps: 10,
        })),
      }),
    ).rejects.toBeInstanceOf(ExperimentTooManyVariantsError);
    // the failed attempts wrote nothing
    expect((await w.repository.find("exp-1"))?.version).toBe(2);
  });

  it("a rollback racing the operator's reweight: both land, neither overwrites the other", async () => {
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));
    // the repository answers the first replace as if another writer had won
    const racing = new Proxy(w.repository, {
      get(target, property, receiver) {
        if (property !== "replace") return Reflect.get(target, property, receiver) as unknown;
        let first = true;
        return async (...args: Parameters<ExperimentRepository["replace"]>) => {
          if (first) {
            first = false;
            await w.service.abortVariant("exp-1", "a", "guardrail");
          }
          return target.replace(...args);
        };
      },
    });
    const service = new ExperimentService({
      repository: racing,
      now: () => NOW,
      newId: () => "x",
      release: () => Promise.resolve(0),
    });

    const next = await service.reweight("exp-1", { weights: { b: 2_000 } });

    expect(
      next.variants.map((variant) => [variant.variantId, variant.status, variant.weightBps]),
    ).toEqual([
      ["a", "aborted-by-guardrail", 0],
      ["b", "active", 2_000],
    ]);
    expect(weightsOfRing(next.slotMap)).toEqual({ b: 2_000 });
  });

  it("gives up with ExperimentConflictError when every attempt loses, writing nothing", async () => {
    await w.service.create(profiles({ a: 1_000 }));
    const losing = new Proxy(w.repository, {
      get(target, property, receiver) {
        if (property === "replace")
          return async (next: { experimentId: string }) => ({
            replaced: false,
            current: await target.find(next.experimentId),
          });
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const service = new ExperimentService({
      repository: losing,
      now: () => NOW,
      newId: () => "x",
      release: () => Promise.resolve(0),
      maxAttempts: 3,
    });

    await expect(service.reweight("exp-1", { weights: { a: 2_000 } })).rejects.toBeInstanceOf(
      ExperimentConflictError,
    );
  });
});

describe("abortVariant (#1665 AC4)", () => {
  it("aborts only that variant: weight 0, its slots to control, status by who, its queued roots released", async () => {
    await w.service.create({
      ...profiles({}),
      mode: ExperimentMode.BuildSplit,
      control: { buildId: "v1" },
      variants: [
        { variantId: "v2", buildId: "v2", weightBps: 1_500 },
        { variantId: "v3", buildId: "v3", weightBps: 500 },
      ],
    });

    const next = await w.service.abortVariant("exp-1", "v2", "guardrail");

    expect(
      next.variants.map((variant) => [variant.variantId, variant.status, variant.weightBps]),
    ).toEqual([
      ["v2", "aborted-by-guardrail", 0],
      ["v3", "active", 500],
    ]);
    expect(weightsOfRing(next.slotMap)).toEqual({ v3: 500 });
    expect(next.status).toBe("active");
    expect(w.released).toEqual([["exp-1", "v2"]]);
  });

  it("an operator's abort is aborted-by-operator, and the release is repeated by a second abort (it is idempotent)", async () => {
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));

    await w.service.abortVariant("exp-1", "a", "operator");
    const again = await w.service.abortVariant("exp-1", "a", "operator");

    expect(again.variants[0]?.status).toBe("aborted-by-operator");
    expect(again.version).toBe(2);
    expect(w.released).toEqual([
      ["exp-1", "a"],
      ["exp-1", "a"],
    ]);
  });

  it("the last variant aborted ends the experiment, kept for its ttl (30 days by default)", async () => {
    await w.service.create({ ...profiles({ a: 1_000 }), ttl: days(2) });
    w.now = new Date(NOW.getTime() + 1_000);

    const next = await w.service.abortVariant("exp-1", "a", "operator");

    expect(next).toMatchObject({
      status: "aborted",
      endedAt: w.now,
      expiresAt: new Date(w.now.getTime() + 2 * 86_400_000),
    });
    const plain = await w.service.create(profiles({ a: 1_000 }));
    expect((await w.service.abortVariant(plain.experimentId, "a", "operator")).expiresAt).toEqual(
      new Date(w.now.getTime() + 30 * 86_400_000),
    );
  });

  it("refuses an unknown variant and an experiment that is gone", async () => {
    await w.service.create(profiles({ a: 1_000 }));

    await expect(w.service.abortVariant("exp-1", "zz", "operator")).rejects.toBeInstanceOf(
      ExperimentNotFoundError,
    );
    await expect(w.service.abortVariant("exp-7", "a", "operator")).rejects.toBeInstanceOf(
      ExperimentNotFoundError,
    );
  });

  it("abort of the whole experiment aborts each active variant and releases the experiment's roots", async () => {
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));

    const next = await w.service.abort("exp-1");

    expect(next.status).toBe("aborted");
    expect(next.variants.map((variant) => variant.status)).toEqual([
      "aborted-by-operator",
      "aborted-by-operator",
    ]);
    expect(next.slotMap.every((owner) => owner === "control")).toBe(true);
    expect(w.released).toEqual([["exp-1", undefined]]);
  });
});

describe("promote", () => {
  it("from a weight the variant no longer has, promotes and marks nothing: the record stands, no root is released (#1665)", async () => {
    const w = world();
    await w.service.create(profiles({ a: 100, b: 200 }));
    const stands = await w.repository.find("exp-1");

    expect(await w.service.promote("exp-1", "b", 199)).toEqual(stands);
    expect(await w.service.markReady("exp-1", "b", 201)).toEqual(stands);
    expect(await w.repository.find("exp-1")).toEqual(stands);
    expect(w.released).toEqual([]);

    expect((await w.service.markReady("exp-1", "b", 200)).variants[1]?.status).toBe(
      "ready-to-promote",
    );
    expect((await w.service.promote("exp-1", "b", 200)).status).toBe("promoted");
    expect(w.released).toEqual([["exp-1", "a"]]);
  });

  it("promotes one variant to the whole ring and aborts the others; it serves until it is closed", async () => {
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));

    const next = await w.service.promote("exp-1", "b");

    expect(next.status).toBe("promoted");
    expect(
      next.variants.map((variant) => [variant.variantId, variant.status, variant.weightBps]),
    ).toEqual([
      ["a", "aborted-by-operator", 0],
      ["b", "promoted", 10_000],
    ]);
    expect(weightsOfRing(next.slotMap)).toEqual({ b: 10_000 });
    // retention removes what has ended: a winner that still serves is kept, however long
    expect([next.endedAt, next.expiresAt]).toEqual([undefined, undefined]);
    expect(w.released).toEqual([["exp-1", "a"]]);
  });

  it("of a shadow mirror records the decision and ends it: it never served", async () => {
    await w.service.create({
      ...profiles({ s: 500, t: 500 }),
      mode: ExperimentMode.ShadowMirror,
      ttl: days(2),
    });

    const next = await w.service.promote("exp-1", "s");

    expect(next).toMatchObject({
      status: "promoted",
      endedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 2 * 86_400_000),
    });
    expect(next.variants.map((variant) => [variant.status, variant.weightBps])).toEqual([
      ["promoted", 0],
      ["aborted-by-operator", 0],
    ]);
    expect(next.slotMap.every((owner) => owner === "control")).toBe(true);
    expect(w.released).toEqual([["exp-1", undefined]]);
  });

  it("refuses an aborted variant and a second promotion", async () => {
    await w.service.create(profiles({ z: 10 }));
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));
    await w.service.abortVariant("exp-2", "a", "operator");
    await expect(w.service.promote("exp-2", "a")).rejects.toBeInstanceOf(ExperimentStateError);
    await w.service.promote("exp-2", "b");
    await expect(w.service.promote("exp-2", "b")).rejects.toBeInstanceOf(ExperimentStateError);
  });
});

describe("close (#1665, r3 answer 1)", () => {
  it("ends a promoted experiment: completed, its slots to control, kept for its ttl; repeated it writes nothing", async () => {
    await w.service.create({ ...profiles({ a: 1_000 }), ttl: days(3) });
    await w.service.promote("exp-1", "a");
    w.now = new Date(NOW.getTime() + 5_000);

    const next = await w.service.close("exp-1");

    expect(next).toMatchObject({
      status: "completed",
      endedAt: w.now,
      expiresAt: new Date(w.now.getTime() + 3 * 86_400_000),
    });
    expect(next.variants[0]).toMatchObject({ status: "promoted", weightBps: 0 });
    expect(next.slotMap.every((owner) => owner === "control")).toBe(true);
    expect((await w.service.close("exp-1")).version).toBe(next.version);
  });

  it("refuses an experiment that still decides, and one that was aborted", async () => {
    await w.service.create(profiles({ a: 1_000 }));
    await expect(w.service.close("exp-1")).rejects.toBeInstanceOf(ExperimentStateError);
    await w.service.abort("exp-1");
    await expect(w.service.close("exp-1")).rejects.toBeInstanceOf(ExperimentStateError);
  });

  it("a winner that turns out bad is aborted while it serves: everything back to control", async () => {
    await w.service.create(profiles({ a: 1_000 }));
    await w.service.promote("exp-1", "a");

    const next = await w.service.abort("exp-1");

    expect(next).toMatchObject({ status: "aborted", endedAt: NOW });
    expect(next.variants[0]).toMatchObject({ status: "aborted-by-operator", weightBps: 0 });
    expect(next.slotMap.every((owner) => owner === "control")).toBe(true);
    expect(w.released).toEqual([["exp-1", undefined]]);
  });

  it("a split of a workflow a winner still serves is refused, in every scope that meets its own", async () => {
    await w.service.create(profiles({ a: 1_000 }));
    await w.service.promote("exp-1", "a");

    for (const tenantScope of ["acme", "*"])
      await expect(
        w.service.create({ ...profiles({ b: 100 }), tenantScope }),
        tenantScope,
      ).rejects.toThrow(/exp-1 is promoted and still serves support: close it/);
    await w.service.create({ ...profiles({ b: 100 }), tenantScope: "beta" });
    await w.service.create({ ...profiles({ b: 100 }), workflow: "billing" });
    await w.service.create({ ...profiles({ s: 100 }), mode: ExperimentMode.ShadowMirror });
    await w.service.close("exp-1");
    await w.service.create(profiles({ b: 100 }));
  });
});

describe("step (#1665 M3)", () => {
  const stepped = (steps: Record<string, readonly number[]>) => {
    const input = profiles(Object.fromEntries(Object.keys(steps).map((id) => [id, 100])));
    return {
      ...input,
      variants: input.variants.map((one) => ({ ...one, stepsBps: steps[one.variantId] })),
    };
  };

  it("gives a variant the next of its steps, from control only, and says since when it has it", async () => {
    await w.service.create(stepped({ a: [500, 2_000], b: [300] }));
    w.now = new Date(NOW.getTime() + 3_600_000);

    const first = await w.service.step("exp-1", "a");

    expect(weightsOfRing(first.slotMap)).toEqual({ a: 500, b: 100 });
    expect(first.variants[0]).toMatchObject({ weightBps: 500, weightedAt: w.now });
    expect(first.variants[1]?.weightedAt).toBeUndefined();
    const second = await w.service.step("exp-1", "a");
    expect(second.variants[0]?.weightBps).toBe(2_000);
    await expect(w.service.step("exp-1", "a")).rejects.toThrow(/no step after 20 %: promote it/);
  });

  it("a weight set by hand goes on from there, and is dated too", async () => {
    await w.service.create(stepped({ a: [500, 2_000] }));
    w.now = new Date(NOW.getTime() + 1_000);

    const by = await w.service.reweight("exp-1", { weights: { a: 700 } });

    expect(by.variants[0]?.weightedAt).toEqual(w.now);
    expect((await w.service.step("exp-1", "a")).variants[0]?.weightBps).toBe(2_000);
  });

  it("two instances that step at once give one step, not two", async () => {
    await w.service.create(stepped({ a: [500, 2_000] }));

    const [one, two] = await Promise.all([
      w.service.step("exp-1", "a", 100),
      w.service.step("exp-1", "a", 100),
    ]);

    expect([one.variants[0]?.weightBps, two.variants[0]?.weightBps]).toEqual([500, 500]);
  });

  it.each([
    ["steps that do not rise", { a: [500, 500] }, /rise/],
    ["a step below the first weight", { a: [50, 500] }, /rise/],
    ["a step that is no whole slot", { a: [505] }, /steps of 10/],
    ["a last step that leaves control nothing", { a: [10_000] }, /leave control/],
    ["steps that together leave control nothing", { a: [6_000], b: [4_000] }, /leave control/],
  ])(
    "refuses %s, when the experiment is made and when a variant is added",
    async (_, steps, why) => {
      await expect(w.service.create(stepped(steps as Record<string, number[]>))).rejects.toThrow(
        why,
      );
      await w.service.create({
        ...profiles({ z: 10 }),
        criteria: { minObservationWindow: hours(1) },
      });
      await expect(
        w.service.reweight("exp-1", {
          addVariants: stepped(steps as Record<string, number[]>).variants,
        }),
      ).rejects.toThrow(why);
    },
  );
});

describe("what only a running monitor does is refused while none runs", () => {
  const monitored = (watched?: Partial<Monitored>) =>
    new ExperimentService({
      ...{ repository: w.repository, now: () => NOW },
      ...(watched && { monitored: () => Promise.resolve({ ...UNMONITORED, ...watched }) }),
      ...{ newId: () => "exp-1", release: () => Promise.resolve(0) },
    });
  const ALL = { monitor: true, runs: true };
  const capped = [{ variantId: "a", profile: "a", weightBps: 100, maxSpendUsd: 5 }];

  it.each([
    ["a guardrail", { guardrails: { maxErrorRateDelta: 0.1 } }, "guardrails.maxErrorRateDelta"],
    ["a cap for every variant", { guardrails: { maxSpendUsdPerVariant: 5 } }, "a spend cap"],
    ["a variant's own cap", { variants: capped }, "a spend cap"],
    ["a promotion by itself", { promotionMode: PromotionMode.AutoProgressive }, "auto-progressive"],
  ])("%s, and nothing is written", async (_, more, named) => {
    const input = { ...profiles({ a: 100 }), ...more };

    for (const none of [undefined, UNMONITORED])
      await expect(monitored(none).create(input)).rejects.toMatchObject({
        code: "experiment.not-monitored",
        message: expect.stringContaining(named) as string,
      });

    expect(await w.repository.find("exp-1")).toBeUndefined();
    expect((await monitored(ALL).create(input)).status).toBe("active");
  });

  it.each([
    ["a cap", { guardrails: { maxSpendUsdPerVariant: 5 } }, { monitor: true }],
    ["an offline build", { guardrails: { targetBuildOfflineGrace: hours(1) } }, { monitor: true }],
    ["a hold count", { guardrails: { maxHoldCount: 2 } }, { monitor: true }],
    ["an error rate", { guardrails: { maxErrorRateDelta: 0.1 } }, { monitor: true, runs: true }],
    [
      "a promotion",
      { promotionMode: PromotionMode.AutoProgressive },
      { monitor: true, runs: true },
    ],
    ["stalled pauses", { guardrails: { maxStalledPauseDelta: 0.1 } }, ALL],
  ])("%s needs what sees it, and no more", async (_, more, needed) => {
    const input = { ...profiles({ a: 100 }), ...more };
    for (const key of Object.keys(needed))
      await expect(monitored({ ...needed, [key]: false }).create(input)).rejects.toMatchObject({
        code: "experiment.not-monitored",
      });
    expect((await monitored(needed).create(input)).status).toBe("active");
  });

  it("a cap of an added variant, of a split only: a shadow's cap is held by its own budget", async () => {
    const added = { addVariants: [{ ...capped[0], variantId: "b" }] } as never;
    await monitored().create(profiles({ a: 100 }));
    await expect(monitored().reweight("exp-1", added)).rejects.toMatchObject({
      code: "experiment.not-monitored",
    });
    expect((await w.repository.find("exp-1"))?.version).toBe(1);
    expect((await monitored(ALL).reweight("exp-1", added)).version).toBe(2);

    const mirror = new ExperimentService({
      ...{ repository: w.repository, now: () => NOW },
      ...{ newId: () => "exp-2", release: () => Promise.resolve(0) },
    });
    const shadows = { ...profiles({}), variants: capped, mode: ExperimentMode.ShadowMirror };
    await expect(
      mirror.create({ ...shadows, guardrails: { maxHoldCount: 1, maxSpendUsdPerVariant: 5 } }),
    ).rejects.toThrow("guardrails.maxHoldCount:");
    await mirror.create({ ...shadows, guardrails: { maxSpendUsdPerVariant: 5 } });
    expect((await mirror.reweight("exp-2", added)).variants[1]?.maxSpendUsd).toBe(5);
  });
});

describe("the shape of a change (experiment.invalid)", () => {
  it.each([
    ["an unknown field", { weight: { a: 200 } }, "weight"],
    [
      "a misspelt cap",
      { addVariants: [{ variantId: "b", profile: "b", weightBps: 10, maxSpendUSD: 5 }] },
      "maxSpendUSD",
    ],
    [
      "a negative cap",
      { addVariants: [{ variantId: "b", profile: "b", weightBps: 10, maxSpendUsd: -1 }] },
      "addVariants.0.maxSpendUsd",
    ],
    [
      "a cap that is no number",
      { addVariants: [{ variantId: "b", profile: "b", weightBps: 10, maxSpendUsd: Number.NaN }] },
      "addVariants.0.maxSpendUsd",
    ],
    ["a weight that is no number", { weights: { a: "200" } }, "weights.a"],
    ["no change at all", null, "the input"],
  ])("%s is refused and nothing is written", async (_, change, named) => {
    await w.service.create(profiles({ a: 100 }));

    await expect(w.service.reweight("exp-1", change as never)).rejects.toMatchObject({
      code: "experiment.invalid",
      message: expect.stringContaining(named) as string,
    });

    expect((await w.repository.find("exp-1"))?.version).toBe(1);
  });

  it.each([Number.NaN, -10, 15, 10_010])(
    "a weight of %d is refused by the ring's rule",
    async (weight) => {
      await w.service.create(profiles({ a: 100 }));
      await expect(w.service.reweight("exp-1", { weights: { a: weight } })).rejects.toBeInstanceOf(
        ExperimentInvalidWeightsError,
      );
    },
  );

  it("an unknown field of a new experiment is refused", async () => {
    const input = { ...profiles({ a: 100 }), guardrails: { maxErorRateDelta: 0.01 } } as never;
    await expect(w.service.create(input)).rejects.toMatchObject({
      code: "experiment.invalid",
      message: expect.stringContaining("maxErorRateDelta") as string,
    });
  });
});
