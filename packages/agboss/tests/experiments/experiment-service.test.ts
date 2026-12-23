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
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { weightsOfRing } from "../../src/experiments/slot-ring.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import type { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { days, type Milliseconds } from "../../src/units/index.js";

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
  it("promotes one variant to the whole ring, aborts the others and ends the experiment as promoted", async () => {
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
    expect(next.endedAt).toEqual(NOW);
    expect(w.released).toEqual([["exp-1", "a"]]);
  });

  it("refuses a shadow mirror, an aborted variant and a second promotion", async () => {
    await w.service.create({ ...profiles({ s: 500 }), mode: ExperimentMode.ShadowMirror });
    await expect(w.service.promote("exp-1", "s")).rejects.toBeInstanceOf(ExperimentStateError);
    await w.service.create(profiles({ a: 1_000, b: 1_000 }));
    await w.service.abortVariant("exp-2", "a", "operator");
    await expect(w.service.promote("exp-2", "a")).rejects.toBeInstanceOf(ExperimentStateError);
    await w.service.promote("exp-2", "b");
    await expect(w.service.promote("exp-2", "b")).rejects.toBeInstanceOf(ExperimentStateError);
  });
});
