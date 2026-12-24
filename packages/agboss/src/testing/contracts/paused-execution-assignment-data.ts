import { expect } from "vitest";
import {
  PauseNoticeKind,
  type PauseRecipients,
  type PauseSeen,
} from "../../infrastructure/pause-notices.js";
import {
  PauseResolution,
  type PauseRecord,
} from "../../infrastructure/paused-execution.repository.js";
import {
  APPROVED_BY_MANAGER,
  BEFORE_DEADLINE,
  changeFromDeadline,
  DEADLINE,
  decideNow,
  DECIDED_ANSWER,
  expiringPauseOf,
  MID,
  NINE,
  RECIPIENTS,
  seenNow,
} from "./paused-execution-data.js";
import { DEFAULT, read, type Store } from "./paused-execution-poll-data.js";

/** Whom a pause is for (#1520): the pause of the cases, and every write of a store that must keep it. */

export const TEAM = {
  assignees: ["ann"],
  assigneeGroups: ["C-1", "C-2"],
  assigneeOrgId: "T-1",
} as const;

export const PAUSE = "pause-a";
const CLAIM = "claim-1";
const POLL_DUE = new Date(NINE.getTime() + 60_000);
export const LATER = new Date(DEADLINE.getTime() + 3_600_000);

/** Asserts that `found` is for the team and for nobody else, and that the entry it was opened with says so. */
export function expectForTeam(found: PauseRecord | undefined): void {
  const { assignees, assigneeGroups, assigneeOrgId, trail } = found ?? expect.fail("no pause");
  expect({ assignees, assigneeGroups, assigneeOrgId }, "whom the pause is for").toStrictEqual(TEAM);
  expect(trail[0], "whom the chain of custody says it was for").toMatchObject(TEAM);
}

/** Opens a pause for the team, sent, its reminder, its poll and its deadline ahead. */
export async function openedForTeam(
  store: Store,
  recipients: PauseRecipients = RECIPIENTS,
): Promise<void> {
  const pause = expiringPauseOf(PAUSE, undefined, { escalationLimits: {}, ...TEAM });
  const trail = pause.trail.map((entry) => ({ ...entry, ...TEAM }));
  await store.findOrCreateByStepKey({ ...pause, trail });
  await store.markSentByTenantIdAndPauseId(DEFAULT, PAUSE, recipients, "JIRA-1", POLL_DUE);
}

export const claimed = (store: Store): Promise<PauseRecord | undefined> =>
  store.claimPoll(DEFAULT, PAUSE, MID, DEADLINE, CLAIM);

export const resolved = async (store: Store, seen?: PauseSeen): Promise<PauseRecord | undefined> =>
  store.resolveByTenantIdAndPauseId(
    DEFAULT,
    PAUSE,
    APPROVED_BY_MANAGER,
    BEFORE_DEADLINE,
    RECIPIENTS,
    seen ?? (await seenNow(store, PAUSE)),
  );

export const polledAnswer = async (
  store: Store,
  seen?: PauseSeen,
): Promise<PauseRecord | undefined> =>
  store.resolveOnPollByTenantIdAndPauseId(
    DEFAULT,
    PAUSE,
    DECIDED_ANSWER,
    BEFORE_DEADLINE,
    RECIPIENTS,
    CLAIM,
    { id: "ann" },
    seen ?? (await seenNow(store, PAUSE)),
  );

/** One write of a pause that says nothing of whom it is for. */
export interface Move {
  /** What comes before it, on the same store. */
  readonly before?: (store: Store) => Promise<unknown>;
  /** The write: what the store answers. */
  readonly run: (store: Store) => Promise<unknown>;
}

/** Every write of the contract that changes a pause and not whom it is for. */
export const MOVES: Readonly<Record<string, Move>> = {
  "marking it sent": {
    run: (store) => store.markSentByTenantIdAndPauseId(DEFAULT, PAUSE, RECIPIENTS, "JIRA-2"),
  },
  "a timeout change": {
    run: async (store) =>
      store.changeTimeoutByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        await changeFromDeadline(store, PAUSE, LATER),
        MID,
        RECIPIENTS,
      ),
  },
  "a poll's claim": { run: claimed },
  "a poll that goes on waiting": {
    before: claimed,
    run: (store) =>
      store.reschedulePoll(DEFAULT, PAUSE, CLAIM, { at: MID, nextPollAt: LATER, failures: 0 }),
  },
  "a poll's release": {
    before: claimed,
    run: (store) => store.releasePoll(DEFAULT, PAUSE, CLAIM),
  },
  "a reminder": {
    run: (store) => store.remindByTenantIdAndPauseId(DEFAULT, PAUSE, MID, RECIPIENTS),
  },
  "a notice told once": {
    run: (store) =>
      store.noticeOnceByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        PauseNoticeKind.Expiring,
        {},
        MID,
        RECIPIENTS,
      ),
  },
  "a hold's lift": {
    run: (store) =>
      store.shiftForHoldByTenantIdAndPauseId(DEFAULT, PAUSE, {
        delta: 60_000,
        heldAt: NINE,
        holdEpoch: 1,
      }),
  },
  "a channel's decision at once": {
    run: (store) => decideNow(store, PAUSE, DECIDED_ANSWER, MID),
  },
  "an answer": { run: (store) => resolved(store) },
  "a poll's answer": { before: claimed, run: (store) => polledAnswer(store) },
  "the take of its answer": {
    before: (store) => resolved(store),
    run: (store) => store.markTakenByTenantIdAndPauseId(DEFAULT, PAUSE).then(() => true),
  },
  "the close of an answer nobody took": {
    before: (store) => resolved(store),
    run: (store) =>
      store.closeUntakenByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        PauseResolution.Cancelled,
        DEADLINE,
        RECIPIENTS,
      ),
  },
  "a cancellation": {
    run: (store) =>
      store.cancelByTenantIdAndPauseId(DEFAULT, PAUSE, PauseResolution.Cancelled, MID, RECIPIENTS),
  },
  "its expiry": {
    run: (store) => store.expireByTenantIdAndPauseId(DEFAULT, PAUSE, {}, DEADLINE, RECIPIENTS),
  },
  "a replacement by another pause": {
    run: async (store) =>
      store.reassignByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        { pauseId: "pause-b", assignees: ["bob"], seen: await seenNow(store, PAUSE) },
        MID,
        RECIPIENTS,
      ),
  },
};

export const readTeam = (store: Store): Promise<PauseRecord> => read(store, PAUSE);
export const MOMENTS = { due: MID, expired: LATER } as const;
