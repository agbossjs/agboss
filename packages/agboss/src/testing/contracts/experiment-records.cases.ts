import { expect } from "vitest";
import type {
  ExperimentRecord,
  ExperimentRepository,
} from "../../infrastructure/experiment.repository.js";
import type { ContractCase } from "./define.js";
import { experimentOf, T0 } from "./experiment-data.js";

/** `ExperimentRepository`'s records (#1665): create, find, list and the compare-and-set `replace`. */
export const experimentRecordCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "a created experiment is read back whole on either instance; its id is taken once",
    run: async ({ first, second }) => {
      const record = experimentOf("exp-1", { endedAt: T0, expiresAt: new Date(T0.getTime() + 1) });

      expect(await first.create(record)).toBe(true);
      expect(await second.create(experimentOf("exp-1", { name: "other" }))).toBe(false);

      expect(await second.find("exp-1")).toEqual(record);
      expect(await first.find("exp-none")).toBeUndefined();
    },
  },
  ...experimentListCases(),
];

/** `ExperimentRepository.list` (#1665): what it selects, its order and its pages. */
const experimentListCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "list answers the experiments of a tenant and of * for a workflow and a status, oldest first, ties by id",
    run: async ({ first, second }) => {
      await first.create(experimentOf("exp-b", {}, 1));
      await first.create(experimentOf("exp-a", {}, 1));
      await first.create(experimentOf("exp-star", { tenantScope: "*" }, 2));
      await first.create(experimentOf("exp-other-tenant", { tenantScope: "beta" }, 3));
      await first.create(experimentOf("exp-other-flow", { workflow: "billing" }, 4));
      await first.create(experimentOf("exp-done", { status: "completed" }, 5));
      const ids = async (query: Parameters<ExperimentRepository["list"]>[0]) =>
        (await second.list(query)).map((record) => record.experimentId);

      expect(
        await ids({ tenantId: "acme", workflow: "support", statuses: ["active"], limit: 10 }),
      ).toEqual(["exp-a", "exp-b", "exp-star"]);
      expect(await ids({ workflow: "support", limit: 10 })).toEqual([
        "exp-a",
        "exp-b",
        "exp-star",
        "exp-other-tenant",
        "exp-done",
      ]);
      expect(await ids({ statuses: ["completed"], limit: 10 })).toEqual(["exp-done"]);
      expect(await ids({ statuses: ["completed", "active"], tenantId: "beta", limit: 9 })).toEqual([
        "exp-star",
        "exp-other-tenant",
      ]);
      expect(await ids({ statuses: [], limit: 9 })).toEqual([]);
      expect(await ids({ limit: 2 })).toEqual(["exp-a", "exp-b"]);
    },
  },
  ...experimentPageCases(),
];

/** The pages of `ExperimentRepository.list` (#1665). */
const experimentPageCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "list goes on after a record, so every experiment is read a page at a time: none twice, none left out, ties by id",
    run: async ({ first, second }) => {
      for (const [id, at] of [
        ["exp-c", 1],
        ["exp-a", 1],
        ["exp-b", 1],
        ["exp-0", 2],
      ] as const)
        await first.create(experimentOf(id, {}, at));
      const read: string[] = [];
      let after: ExperimentRecord | undefined;
      // one look more than there are records: the last one answers none
      for (let look = 0; look < 5; look += 1) {
        const page = await second.list({ statuses: ["active"], limit: 1, after });
        read.push(...page.map((one) => one.experimentId));
        after = page[0] ?? after;
      }

      expect(read).toEqual(["exp-a", "exp-b", "exp-c", "exp-0"]);
    },
  },
  {
    name: "list refuses a limit that is not a whole number of 1 or more",
    run: async ({ first }) => {
      for (const limit of [0, -1, 1.5, Number.NaN])
        await expect(first.list({ limit })).rejects.toThrow(RangeError);
    },
  },
];

/** `ExperimentRepository`'s compare-and-set `replace` (#1665). */
export const experimentReplaceCases = (): readonly ContractCase<ExperimentRepository>[] => [
  {
    name: "replace stores the next record as version + 1 only while the stored version is the expected one",
    run: async ({ first, second }) => {
      await first.create(experimentOf("exp-1"));

      const won = await second.replace(experimentOf("exp-1", { name: "renamed", version: 99 }), 1);
      const lost = await first.replace(experimentOf("exp-1", { name: "stale" }), 1);

      expect(won).toMatchObject({ replaced: true, record: { name: "renamed", version: 2 } });
      expect(lost).toMatchObject({ replaced: false, current: { name: "renamed", version: 2 } });
      expect(await first.find("exp-1")).toMatchObject({ name: "renamed", version: 2 });
    },
  },
  {
    name: "replace of an experiment that is not kept writes nothing and says there is none",
    run: async ({ first }) => {
      expect(await first.replace(experimentOf("exp-none"), 1)).toEqual({
        replaced: false,
        current: undefined,
      });
      expect(await first.find("exp-none")).toBeUndefined();
    },
  },
  {
    name: "writers racing one version: exactly one wins, every other reads the winner's record",
    run: async ({ first, second }) => {
      await first.create(experimentOf("exp-1"));

      const outcomes = await Promise.all(
        Array.from({ length: 8 }, (_, writer) =>
          (writer % 2 === 0 ? first : second).replace(
            experimentOf("exp-1", { name: `writer-${String(writer)}` }),
            1,
          ),
        ),
      );

      const winners = outcomes.filter((outcome) => outcome.replaced);
      expect(winners).toHaveLength(1);
      const stored = await first.find("exp-1");
      expect(stored?.version).toBe(2);
      for (const outcome of outcomes)
        if (!outcome.replaced) expect(outcome.current?.name).toBe(stored?.name);
    },
  },
];
