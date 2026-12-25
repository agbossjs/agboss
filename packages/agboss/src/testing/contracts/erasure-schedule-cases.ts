import { expect } from "vitest";
import type { EraseSelection } from "../../app/erase-types.js";
import { erasurePollCases } from "./erasure-poll-cases.js";
import type { ErasureCase } from "./erasure-cases.js";
import { SUBJECTS, type ErasureContractTarget, type RawRow } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { reservedFor } from "./erasure-plant-schedule.js";
import { erased, inWorld } from "./erasure-world.js";

/**
 * The fires of the schedules (#1615) in the erasure contract: a ledger row holds no canary — ids and instants —, so the
 * sweep of the canaries cannot miss it. It goes with the tree it started, whichever key reached the tree.
 */

const LEDGER = "agboss_schedule_fires";

const SCOPES: readonly {
  readonly name: string;
  readonly selection: EraseSelection;
  readonly gone: readonly string[];
}[] = [
  {
    name: "a tenant's",
    selection: { tenantId: "t-a" },
    gone: ["root-t-a-o-1", "root-t-a-o-2"],
  },
  {
    name: "an owner's",
    selection: { tenantId: "t-a", ownerId: "o-1" },
    gone: ["root-t-a-o-1"],
  },
  {
    name: "a thread's",
    selection: { tenantId: "t-a", threadId: "thread-t-a-o-1" },
    gone: ["root-t-a-o-1"],
  },
];

/** The trees the ledger's raw rows name. */
const firedIn = (rows: readonly RawRow[]): readonly (string | undefined)[] =>
  rows
    .filter(({ collection }) => collection === LEDGER)
    .map(({ cells }) => cells.execution_id ?? cells.executionId)
    .sort();

const erasureFireCases = (target: ErasureContractTarget): readonly ErasureCase[] =>
  SCOPES.map(({ name, selection, gone }) => ({
    name: `${name} erasure removes the fires of its trees from the schedules' ledger, and every other one stays`,
    run: () =>
      inWorld(target, async (world) => {
        const { schedules } = world.world.stores;
        if (schedules === undefined) {
          // no schedules: nothing fired, and the case proves nothing
          expect(schedules).toBeUndefined();
          return;
        }
        await plantAll(world.world.stores, world.ledger);
        const all = SUBJECTS.map(({ rootExecutionId }) => rootExecutionId).sort();
        expect(firedIn(await world.world.rawRows())).toEqual(all);

        const notSelected = await erased(world, selection);

        expect(notSelected.has(LEDGER)).toBe(false);
        expect(firedIn(await world.world.rawRows())).toEqual(
          all.filter((root) => !gone.includes(root)),
        );
      }),
  }));

/** An instance reserved a slot, queued its root and went on only once the root's thread was erased. */
const lateCommitCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a fire committed after its tree was erased leaves no row in the schedules' ledger",
  run: () =>
    inWorld(target, async (world) => {
      const { schedules } = world.world.stores;
      const [subject] = SUBJECTS;
      if (schedules === undefined || subject === undefined) {
        // no schedules: nothing fired, and the case proves nothing
        expect(schedules).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const { tenantId, threadId, rootExecutionId } = subject;
      const commits = await reservedFor(schedules, subject);
      await erased(world, { tenantId, threadId });

      expect(await commits()).toBe("committed");

      expect(firedIn(await world.world.rawRows())).not.toContain(rootExecutionId);
    }),
});

/** The cases about the rows of one store besides the trees' own: the polled actor's and the schedules' ledger's. */
export const erasureStoreCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...erasurePollCases(target),
  ...erasureFireCases(target),
  lateCommitCase(target),
];
