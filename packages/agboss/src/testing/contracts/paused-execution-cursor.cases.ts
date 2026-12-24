import { expect } from "vitest";
import {
  PauseStatus,
  type PausedExecutionRepository,
  type PauseRecord,
} from "../../infrastructure/paused-execution.repository.js";
import { PauseResolution } from "../../infrastructure/pause-record.js";
import { NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { expiringPauseOf, TEN } from "./paused-execution-data.js";

/** #935: a page's cursor is a monotonic insertion sequence, never a position — no number is given twice. */
type Instances = ContractInstances<PausedExecutionRepository>;
const ids = (pauses: readonly PauseRecord[]): readonly string[] =>
  pauses.map((pause) => pause.pauseId);
const statuses = [PauseStatus.Pending, PauseStatus.Cancelled];

type Page = Awaited<ReturnType<PausedExecutionRepository["findOpenAfter"]>>;

/** Every pause of a listing, read by its cursors. */
async function listed(read: (after?: string) => Promise<Page>): Promise<readonly string[]> {
  const found: string[] = [];
  let after: string | undefined;
  // bounded: a cursor that never ends is a failed case, not a hang
  for (let pages = 0; pages < 20; pages += 1) {
    const page = await read(after);
    found.push(...ids(page.pauses));
    after = page.next;
    if (after === undefined) break;
  }
  return found;
}

export const CURSOR_CASES: readonly ContractCase<PausedExecutionRepository>[] = [
  {
    name: "#935 page 1, the cursor row and every later one deleted, a pause inserted: the old cursor returns it (findPageByTenantId and findOpenAfter)",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const n of [1, 2, 3])
        await first.findOrCreateByStepKey(
          expiringPauseOf(`p${String(n)}`, `run-1:s:1:${String(n)}`),
        );
      const one = await second.findPageByTenantId("default", { statuses }, 2);
      const open = await second.findOpenAfter(undefined, 2);
      for (const id of ["p2", "p3"])
        await first.cancelByTenantIdAndPauseId(
          "default",
          id,
          PauseResolution.Cancelled,
          new Date("2020-01-01T00:00:00.000Z"),
          NO_RECIPIENTS,
        );
      await first.deleteByResolvedAtBefore(TEN);
      await first.findOrCreateByStepKey(expiringPauseOf("p4", "run-1:s:1:4"));

      const two = await second.findPageByTenantId("default", { statuses }, 2, one.next);
      const openTwo = await second.findOpenAfter(open.next, 2);

      expect(ids(one.pauses)).toEqual(["p1", "p2"]);
      expect(ids(two.pauses)).toEqual(["p4"]);
      expect(ids(openTwo.pauses)).toEqual(["p4"]);
    },
  },
  {
    // a sequence ordered as text puts 10, 11 and 12 before 2: twelve pauses of a fresh table cross from 9 to 10. The
    // contract cannot choose a store's numbers, so a store's own regression test, which can set them, stays. The scans by
    // time (deadline, reminder, due poll, unsent reassignment) are not read here: they tie-break by tenant and id as text
    name: "#935 pages of limit 5 list twelve pauses once each, in the order inserted — never in the order of their numbers' text (every paged listing)",
    run: async ({ first, second }: Instances): Promise<void> => {
      // the ids run backwards: an order by pause id is not the insertion order either
      const inserted = Array.from({ length: 12 }, (_, index) => `p${String(30 - index)}`);
      for (const id of inserted)
        await first.findOrCreateByStepKey(expiringPauseOf(id, `run-1:s:1:${id}`));

      const pending = { statuses: [PauseStatus.Pending] };
      expect(await listed((after) => second.findOpenAfter(after, 5))).toEqual(inserted);
      expect(
        await listed((after) => second.findPageByTenantId("default", pending, 5, after)),
      ).toEqual(inserted);
      expect(await listed((after) => second.findPageOfAllTenants(pending, 5, after))).toEqual(
        inserted,
      );

      const closedAt = new Date("2020-01-01T00:00:00.000Z");
      for (const id of inserted)
        await first.cancelByTenantIdAndPauseId(
          "default",
          id,
          PauseResolution.Cancelled,
          closedAt,
          NO_RECIPIENTS,
        );
      expect(await listed((after) => second.findClosedByResolvedAtBefore(TEN, 5, after))).toEqual(
        inserted,
      );
    },
  },
];
