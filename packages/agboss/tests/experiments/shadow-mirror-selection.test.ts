/** #1665 AC3 (selection): which shadow variants an execution is mirrored into — each by its own rate, capped per experiment. */
import { describe, expect, it } from "vitest";
import { ExperimentRouter } from "../../src/experiments/experiment-router.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");

async function world(rates: Record<string, number>, maxConcurrentShadows?: number) {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const service = new ExperimentService({
    repository,
    now: () => NOW,
    newId: () => "exp-1",
    newSalt: () => "salt-1",
    release: () => Promise.resolve(0),
  });
  await service.create({
    name: "shadows",
    workflow: "support",
    tenantScope: "acme",
    mode: ExperimentMode.ShadowMirror,
    control: { profile: "base" },
    maxConcurrentShadows,
    variants: Object.entries(rates).map(([variantId, weightBps]) => ({
      variantId,
      profile: variantId,
      weightBps,
    })),
  });
  return { router: new ExperimentRouter({ repository, now: () => NOW }), service };
}

const run = (at: number) => ({
  tenantId: "acme",
  workflow: "support",
  threadId: `t${String(at)}`,
  executionId: `run-${String(at)}`,
});

describe("mirrors (#1665 AC3)", () => {
  it("each variant is chosen by its own rate: 100 % always, 0.1 % rarely, independent of the others", async () => {
    const { router } = await world({ all: 10_000, few: 100, half: 5_000 });

    const picked = await Promise.all(
      Array.from({ length: 4_000 }, (_, at) => router.mirrors(run(at))),
    );
    const count = (id: string) =>
      picked.filter((list) => list.some((one) => one.variantId === id)).length;

    expect(count("all")).toBe(4_000);
    expect(count("few")).toBeGreaterThan(10);
    expect(count("few")).toBeLessThan(80);
    expect(count("half")).toBeGreaterThan(1_800);
    expect(count("half")).toBeLessThan(2_200);
  });

  it("every chosen variant is answered with its experiment's cap on concurrent shadows, 4 by default (Q6)", async () => {
    const rates = Object.fromEntries(
      Array.from({ length: 6 }, (_, at) => [`s${String(at)}`, 10_000]),
    );
    const mirrored = await (await world(rates)).router.mirrors(run(1));
    // what is over the cap is dropped, and counted, by whoever knows how many are queued and running
    expect(mirrored.map((one) => one.variantId)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
    expect(new Set(mirrored.map((one) => one.maxConcurrentShadows))).toEqual(new Set([4]));
    const [capped] = await (await world(rates, 2)).router.mirrors(run(1));
    expect(capped?.maxConcurrentShadows).toBe(2);
  });

  it("an aborted shadow, another workflow and another tenant mirror nothing; a shadow experiment never routes a root", async () => {
    const { router, service } = await world({ a: 10_000, b: 10_000 });
    await service.abortVariant("exp-1", "a", "operator");

    expect((await router.mirrors(run(1))).map((one) => one.variantId)).toEqual(["b"]);
    expect(await router.mirrors({ ...run(1), workflow: "billing" })).toEqual([]);
    expect(await router.mirrors({ ...run(1), tenantId: "beta" })).toEqual([]);
    expect(await router.assign(run(1))).toBeUndefined();
  });
});
