import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import { deltaOf, everyBucket, HOUR, HOUR_MS, metricsOf } from "./reflection-rollup-data.js";

/** The reflection rollup contract's reads of buckets (#1664): the filters, the scope, the order. */

const runs = (totalRuns: number) => metricsOf({ totalRuns });

/** Five buckets: control at two hours, a canary variant, a shadow run, another workflow and another tenant. */
async function seeded(store: ReflectionRollupRepository): Promise<void> {
  await store.recordRunDelta(deltaOf({ metrics: runs(1) }));
  await store.recordRunDelta(deltaOf({ bucketStartMs: HOUR + HOUR_MS, metrics: runs(2) }));
  await store.recordRunDelta(deltaOf({ experimentId: "exp-1", variantId: "b", metrics: runs(4) }));
  await store.recordRunDelta(deltaOf({ isShadowDryRun: true, metrics: runs(8) }));
  await store.recordRunDelta(
    deltaOf({ workflow: "billing", buildId: "build-2", metrics: runs(16) }),
  );
  await store.recordRunDelta(deltaOf({ tenantId: "globex", metrics: runs(32) }));
}

const totalsOf = async (
  store: ReflectionRollupRepository,
  filter: Parameters<ReflectionRollupRepository["queryBuckets"]>[0],
): Promise<readonly number[]> => (await store.queryBuckets(filter)).map((one) => one.totalRuns);

const REFLECTION_QUERY_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "the primary scope leaves out an experiment's variants and the shadow runs",
    run: async ({ first, second }) => {
      await seeded(first);

      expect(await totalsOf(second, { tenantId: "acme", scope: "primary" })).toEqual([16, 1, 2]);
    },
  },
  {
    name: "the primary scope counts an experiment's control: the ordinary traffic; not its shadow runs",
    run: async ({ first, second }) => {
      await seeded(first);
      const control = { experimentId: "exp-1", variantId: "control" } as const;
      await first.recordRunDelta(deltaOf({ ...control, metrics: runs(128) }));
      await first.recordRunDelta(deltaOf({ ...control, isShadowDryRun: true, metrics: runs(256) }));
      const primary = { tenantId: "acme", scope: "primary" } as const;

      expect(await totalsOf(second, primary)).toEqual([16, 1, 128, 2]);
      expect(await totalsOf(second, { ...primary, experimentId: "exp-1" })).toEqual([128]);
      expect(await totalsOf(second, { ...primary, variantId: "b" })).toEqual([]);
      expect(await totalsOf(second, { ...control, scope: "include-canaries" })).toEqual([128]);
    },
  },
  {
    name: "include-canaries adds the live canary slices, shadow-only holds the dry runs alone, and no tenant means every one",
    run: async ({ first, second }) => {
      await seeded(first);

      await first.recordRunDelta(
        deltaOf({
          tenantId: "globex",
          experimentId: "exp-1",
          variantId: "s",
          isShadowDryRun: true,
          metrics: runs(64),
        }),
      );

      const canaries = { scope: "include-canaries" } as const;
      expect(await totalsOf(second, { ...canaries, tenantId: "acme" })).toEqual([16, 1, 4, 2]);
      expect(await totalsOf(second, canaries)).toEqual([16, 1, 4, 32, 2]);
      expect(await totalsOf(second, { tenantId: "acme", scope: "shadow-only" })).toEqual([8]);
      expect(await totalsOf(second, { scope: "shadow-only" })).toEqual([8, 64]);
      expect(await totalsOf(second, { scope: "shadow-only", experimentId: "exp-1" })).toEqual([64]);
    },
  },
  {
    name: "an experiment and a variant select its slice, a workflow and a build theirs",
    run: async ({ first }) => {
      await seeded(first);
      const all = { tenantId: "acme", scope: "include-canaries" } as const;

      expect(await totalsOf(first, { ...all, experimentId: "exp-1" })).toEqual([4]);
      expect(await totalsOf(first, { ...all, experimentId: "exp-1", variantId: "a" })).toEqual([]);
      expect(await totalsOf(first, { ...all, variantId: "b" })).toEqual([4]);
      expect(await totalsOf(first, { ...all, workflow: "billing" })).toEqual([16]);
      expect(await totalsOf(first, { ...all, buildId: "build-2" })).toEqual([16]);
      expect(await totalsOf(first, { ...all, experimentId: "exp-1", scope: "primary" })).toEqual(
        [],
      );
    },
  },
  {
    name: "since is inclusive and until exclusive, by the hour a bucket starts",
    run: async ({ first }) => {
      await seeded(first);
      const primary = { tenantId: "acme", scope: "primary" } as const;

      expect(await totalsOf(first, { ...primary, sinceMs: HOUR + HOUR_MS })).toEqual([2]);
      expect(await totalsOf(first, { ...primary, untilMs: HOUR + HOUR_MS })).toEqual([16, 1]);
      expect(await totalsOf(first, { ...primary, sinceMs: HOUR, untilMs: HOUR })).toEqual([]);
      expect(
        await totalsOf(first, { ...primary, sinceMs: HOUR + 1, untilMs: HOUR + HOUR_MS }),
      ).toEqual([]);
    },
  },
  {
    name: "buckets come by their hour, then by workflow, build, profile, experiment and variant",
    run: async ({ first }) => {
      await first.recordRunDelta(deltaOf({ bucketStartMs: HOUR + HOUR_MS, metrics: runs(1) }));
      await first.recordRunDelta(deltaOf({ workflow: "zeta", metrics: runs(2) }));
      await first.recordRunDelta(deltaOf({ workflow: "alpha", buildId: "b2", metrics: runs(3) }));
      await first.recordRunDelta(deltaOf({ workflow: "alpha", buildId: "b1", metrics: runs(4) }));
      await first.recordRunDelta(
        deltaOf({ workflow: "alpha", buildId: "b1", profile: "z", metrics: runs(5) }),
      );
      await first.recordRunDelta(
        deltaOf({
          workflow: "alpha",
          buildId: "b1",
          experimentId: "e",
          variantId: "v",
          metrics: runs(6),
        }),
      );
      await first.recordRunDelta(
        deltaOf({
          workflow: "alpha",
          buildId: "b1",
          experimentId: "e",
          isShadowDryRun: true,
          metrics: runs(7),
        }),
      );

      const every = await everyBucket(first, "acme");
      expect(every.map((one) => one.totalRuns)).toEqual([4, 6, 5, 3, 2, 1, 7]);
    },
  },
];

export const reflectionQueryCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_QUERY_CASES;
