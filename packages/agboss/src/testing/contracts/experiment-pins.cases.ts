import { expect } from "vitest";
import type {
  ExperimentRepository,
  StickyPin,
} from "../../infrastructure/experiment.repository.js";
import type { ContractCase } from "./define.js";
import { experimentOf, pinnedIn, pinOf, T0 } from "./experiment-data.js";

/** `ExperimentRepository`'s sticky pins and sweep (#1665). */
export const experimentPinCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "the first pin of a subject is kept and every instance reads it; a later pin of the same key answers the first",
    run: async ({ first, second }) => {
      const kept = await pinnedIn(first, pinOf("thread-1", "v1", { ownerId: "owner-1" }));
      const later = await pinnedIn(second, pinOf("thread-1", "v2"));

      expect(kept).toEqual(pinOf("thread-1", "v1", { ownerId: "owner-1" }));
      expect(later).toEqual(kept);
      expect(await second.findPin(pinOf("thread-1"))).toEqual(kept);
    },
  },
  {
    name: "a pin is of its tenant, experiment, kind and subject: any one different is another pin",
    run: async ({ first }) => {
      await pinnedIn(first, pinOf("s", "v1"));
      const others = [
        pinOf("s", "v2", { tenantId: "beta" }),
        pinOf("s", "v3", { experimentId: "exp-2" }),
        pinOf("s", "v4", { kind: "owner", ownerId: "s" }),
        pinOf("t", "v5"),
      ];

      for (const other of others) expect(await pinnedIn(first, other)).toEqual(other);

      expect(await first.findPin(pinOf("s"))).toMatchObject({ variantId: "v1" });
      expect(await first.findPin(pinOf("missing"))).toBeUndefined();
    },
  },
  {
    name: "instances pinning one thread at once learn one variant",
    run: async ({ first, second }) => {
      const pinned = await Promise.all(
        Array.from({ length: 8 }, (_, writer) =>
          pinnedIn(writer % 2 === 0 ? first : second, pinOf("thread-1", `v${String(writer)}`)),
        ),
      );

      expect(new Set(pinned.map((pin) => pin.variantId)).size).toBe(1);
      expect((await first.findPin(pinOf("thread-1")))?.variantId).toBe(pinned[0]?.variantId);
    },
  },
];

/** `ExperimentRepository`'s pins as they are read back (#1665). */
export const experimentPinReadCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "a pin without a thread or an owner is read back without them",
    run: async ({ first }) => {
      const tenantWide: StickyPin = {
        tenantId: "acme",
        experimentId: "exp-1",
        kind: "tenant",
        subjectKey: "acme",
        variantId: "v1",
        createdAt: T0,
      };

      await pinnedIn(first, tenantWide);

      const read = await first.findPin(tenantWide);
      expect(read).toEqual(tenantWide);
      expect(read).not.toHaveProperty("threadId");
      expect(read).not.toHaveProperty("ownerId");
    },
  },
];

/** `ExperimentRepository`'s sweep of expired experiments and their pins (#1665). */
export const experimentSweepCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "the sweep removes the experiments that expired before the cutoff with their pins, and nothing else",
    run: async ({ first, second }) => {
      const cutoff = new Date(T0.getTime() + 1_000);
      await first.create(experimentOf("exp-old", { expiresAt: new Date(T0.getTime() + 999) }));
      await first.create(experimentOf("exp-edge", { expiresAt: cutoff }));
      await first.create(experimentOf("exp-live"));
      await pinnedIn(first, pinOf("a", "v1", { experimentId: "exp-old" }));
      await pinnedIn(first, pinOf("a", "v1", { experimentId: "exp-live" }));

      expect(await second.deleteExpiredBefore(cutoff)).toBe(1);

      expect(await first.find("exp-old")).toBeUndefined();
      expect(await first.findPin(pinOf("a", "v1", { experimentId: "exp-old" }))).toBeUndefined();
      expect(await first.find("exp-edge")).toBeDefined();
      expect(await first.find("exp-live")).toBeDefined();
      expect(await first.findPin(pinOf("a", "v1", { experimentId: "exp-live" }))).toBeDefined();
      expect(await second.deleteExpiredBefore(cutoff)).toBe(0);
    },
  },
];
