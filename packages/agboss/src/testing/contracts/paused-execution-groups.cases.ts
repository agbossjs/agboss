import { expect } from "vitest";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import {
  APPROVED_BY_MANAGER,
  BEFORE_DEADLINE,
  CHANNEL_KEY,
  expiringPauseOf,
  RECIPIENTS,
  seenNow,
} from "./paused-execution-data.js";
import { noticesOf, peeker } from "./paused-execution-mailboxes.js";
import { reassignWith, type Instances } from "./paused-execution-reassign-data.js";

/**
 * #1520: a pause for a group (`assigneeGroups`) or for people of one organisation (`assigneeOrgId`). A store keeps both as it
 * keeps `assignees` — on the record, in the chain of custody, in the `reassigned` notice — and compares them in its writes: a
 * field it dropped would let anybody answer, or nobody.
 */
const FOR_TEAM = { assignees: ["ann"], assigneeGroups: ["C-1", "C-2"], assigneeOrgId: "T-1" };

const opened = async (store: PausedExecutionRepository): Promise<void> => {
  await store.findOrCreateByStepKey(
    expiringPauseOf("pause-a", "run-1:clerk-agent:1:call-1", { escalationLimits: {}, ...FOR_TEAM }),
  );
  await store.markSentByTenantIdAndPauseId("default", "pause-a", RECIPIENTS, "JIRA-1");
};

const read = (store: PausedExecutionRepository, pauseId: string) =>
  store.findByTenantIdAndPauseId("default", pauseId);

export const GROUP_CASES: readonly ContractCase<PausedExecutionRepository>[] = [
  {
    name: "#1520: a pause's groups and organisation are read back by every read as they were written",
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first);
      const page = await second.findPageOfAllTenants({ statuses: ["pending" as never] }, 10);
      const reads = [
        await read(second, "pause-a"),
        page.pauses[0],
        (await second.findAllByTenantIdAndRootExecutionId("default", "run-1"))[0],
      ];
      for (const one of reads) expect(one).toMatchObject(FOR_TEAM);
    },
  },
  {
    name: "#1520: an in-place change replaces the persons, the groups and the organisation together, in the record, its trail and the notice",
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first);
      await reassignWith(second, "pause-a", { assigneeGroups: ["C-9"] });

      const moved = await read(first, "pause-a");
      expect(moved?.assigneeGroups).toStrictEqual(["C-9"]);
      expect(moved?.trail.at(-1)?.assigneeGroups).toStrictEqual(["C-9"]);
      for (const gone of ["assignees", "assigneeOrgId"]) expect(moved).not.toHaveProperty(gone);
      const [told] = noticesOf(await peeker(first)(), "pause-a", CHANNEL_KEY).slice(-1);
      expect(told).toMatchObject({
        assigneeGroups: ["C-9"],
        previousAssignees: FOR_TEAM.assignees,
        previousAssigneeGroups: FOR_TEAM.assigneeGroups,
      });

      const released = await reassignWith(second, "pause-a", {});
      expect(released).not.toHaveProperty("assigneeGroups");
    },
  },
  {
    name: "#1520: a replacement is for the groups and the organisation the change names, never the old pause's",
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first);
      await reassignWith(first, "pause-a", { pauseId: "pause-b", assignees: ["bob"] });
      await reassignWith(second, "pause-b", {
        pauseId: "pause-c",
        assigneeGroups: ["C-9"],
        assigneeOrgId: "T-2",
      });

      const middle = await read(second, "pause-b");
      expect(middle?.assignees).toStrictEqual(["bob"]);
      for (const gone of ["assigneeGroups", "assigneeOrgId"])
        expect(middle).not.toHaveProperty(gone);
      expect(await read(first, "pause-c")).toMatchObject({
        assigneeGroups: ["C-9"],
        assigneeOrgId: "T-2",
      });
    },
  },
  {
    name: "#1520: an answer permitted for another group or organisation than the pause has now is not recorded",
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first);
      const now = await seenNow(second, "pause-a");
      const answer = (seen: typeof now) =>
        second.resolveByTenantIdAndPauseId(
          "default",
          "pause-a",
          APPROVED_BY_MANAGER,
          BEFORE_DEADLINE,
          RECIPIENTS,
          seen,
        );
      expect(await answer({ ...now, assigneeGroups: ["C-1"] })).toBeUndefined();
      expect(await answer({ ...now, assigneeOrgId: "T-2" })).toBeUndefined();
      expect(await answer(now)).toBeDefined();
    },
  },
];
