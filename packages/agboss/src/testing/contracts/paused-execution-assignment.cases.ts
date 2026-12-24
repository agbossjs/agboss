import { expect } from "vitest";
import {
  PauseResolution,
  PauseStatus,
  type PauseRecord,
} from "../../infrastructure/paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  expectForTeam,
  MOMENTS,
  MOVES,
  openedForTeam,
  PAUSE,
  readTeam,
  TEAM,
} from "./paused-execution-assignment-data.js";
import { expiringPauseOf, MID } from "./paused-execution-data.js";
import { ASSIGNMENT_SEEN_CASES } from "./paused-execution-assignment-seen.cases.js";
import { DEFAULT, type Store } from "./paused-execution-poll-data.js";
import { reassignWith } from "./paused-execution-reassign-data.js";

/**
 * #1520: whom a pause is for — its persons, its groups, their organisation — survives every write, comes back from every read, and is
 * part of every check. A store that loses a group on one of them turns a question for a team into one that anybody approves.
 */
type Instances = ContractInstances<Store>;
type Case = ContractCase<Store>;

const isRecord = (answer: unknown): answer is PauseRecord =>
  typeof answer === "object" && answer !== null && "pauseId" in answer;

const WRITE_CASES: readonly Case[] = Object.entries(MOVES).map(([what, { before, run }]) => ({
  name: `#1520: ${what} leaves a pause for the persons, the groups and the organisation it was for`,
  run: async ({ first, second }: Instances): Promise<void> => {
    await openedForTeam(first);
    await before?.(first);
    const answer = await run(second);
    expect(answer, "the write was not made").not.toBe(false);
    expect(answer, "the write was not made").toBeDefined();
    if (isRecord(answer) && answer.pauseId === PAUSE) expectForTeam(answer);
    expectForTeam(await readTeam(first));
  },
}));

/** A read that gives pauses. */
interface Read {
  /** How the pause gets there; absent: opened for the team. */
  readonly before?: (store: Store) => Promise<unknown>;
  readonly run: (store: Store) => Promise<readonly (PauseRecord | undefined)[]>;
}

const PENDING = { statuses: [PauseStatus.Pending] };

const READS: Readonly<Record<string, Read>> = {
  "by its id": { run: async (store) => [await readTeam(store)] },
  "by its step key": {
    run: async (store) => {
      const { rootExecutionId, stepKey } = expiringPauseOf(PAUSE);
      return [
        await store.findByTenantIdAndRootExecutionIdAndStepKey(DEFAULT, rootExecutionId, stepKey),
      ];
    },
  },
  "of its tree": {
    run: (store) =>
      store.findAllByTenantIdAndRootExecutionId(DEFAULT, expiringPauseOf(PAUSE).rootExecutionId),
  },
  "by a step's second try": {
    run: async (store) => [await store.findOrCreateByStepKey(expiringPauseOf("pause-z"))],
  },
  "of a tenant's page": {
    run: async (store) => (await store.findPageByTenantId(DEFAULT, PENDING, 10)).pauses,
  },
  "of every tenant's page": {
    run: async (store) => (await store.findPageOfAllTenants(PENDING, 10)).pauses,
  },
  "of the open ones": { run: async (store) => (await store.findOpenAfter(undefined, 10)).pauses },
  "of the due polls": { run: (store) => store.findDuePolls(MOMENTS.due, 10) },
  "of the due reminders": { run: (store) => store.findPendingByRemindAtBefore(MOMENTS.due, 10) },
  "of the expired ones": {
    run: (store) => store.findPendingByExpiresAtBefore(MOMENTS.expired, 10),
  },
  "of the closed ones": {
    // every notice delivered: only such a pause is up for the retention
    before: async (store) => {
      await openedForTeam(store, NO_RECIPIENTS);
      await store.cancelByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        PauseResolution.Cancelled,
        MID,
        NO_RECIPIENTS,
      );
    },
    run: async (store) => (await store.findClosedByResolvedAtBefore(MOMENTS.expired, 10)).pauses,
  },
};

const READ_CASES: readonly Case[] = Object.entries(READS).map(
  ([what, { before = openedForTeam, run }]) => ({
    name: `#1520: the read ${what} gives the persons, the groups and the organisation a pause is for`,
    run: async ({ first, second }: Instances): Promise<void> => {
      await before(first);
      const found = await run(second);
      expect(found, "the read finds the pause").toHaveLength(1);
      expectForTeam(found[0]);
    },
  }),
);

const MOVED_CASES: readonly Case[] = [
  {
    name: "#1520: the read of the replacements that were never sent gives the groups and the organisation they are for",
    run: async ({ first, second }: Instances): Promise<void> => {
      await openedForTeam(first);
      const { assigneeGroups, assigneeOrgId } = TEAM;
      await reassignWith(first, PAUSE, { pauseId: "pause-b", assigneeGroups, assigneeOrgId });

      const [unsent] = await second.findPendingUnsentReassignedBefore(MOMENTS.expired, 10);
      expect(unsent).toMatchObject({ pauseId: "pause-b", assigneeGroups, assigneeOrgId });
      expect(unsent?.trail.at(-1)).toMatchObject({ assigneeGroups, assigneeOrgId });
    },
  },
  {
    name: "#1520: a pause reassigned in place is for the groups and the organisation the change names, and its chain of custody says so",
    run: async ({ first, second }: Instances): Promise<void> => {
      await openedForTeam(first);
      const next = { assigneeGroups: ["C-9"], assigneeOrgId: "T-2" };
      const answer = await reassignWith(second, PAUSE, next);

      for (const pause of [answer, await readTeam(first)]) {
        expect(pause).toMatchObject(next);
        expect(pause).not.toHaveProperty("assignees");
        expect(pause?.trail[0]).toMatchObject(TEAM);
        expect(pause?.trail.at(-1)).toMatchObject(next);
      }
    },
  },
];

export const ASSIGNMENT_CASES: readonly ContractCase<Store>[] = [
  ...WRITE_CASES,
  ...READ_CASES,
  ...MOVED_CASES,
  ...ASSIGNMENT_SEEN_CASES,
];
