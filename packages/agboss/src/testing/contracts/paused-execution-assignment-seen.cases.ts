import { expect } from "vitest";
import type { PauseSeen } from "../../infrastructure/pause-notices.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  claimed,
  LATER,
  openedForTeam,
  PAUSE,
  polledAnswer,
  readTeam,
  resolved,
} from "./paused-execution-assignment-data.js";
import {
  changeFromDeadline,
  DECIDED_ANSWER,
  MID,
  RECIPIENTS,
  seenNow,
} from "./paused-execution-data.js";
import { DEFAULT, type Store } from "./paused-execution-poll-data.js";

/** Whom a pause is for is part of every compare-and-set (#1520): a permission given over other people is none. */

/** A write that is checked against the pause as its caller saw it (`seen`). */
interface CheckedMove {
  readonly before?: (store: Store) => Promise<unknown>;
  /** The write over `seen`: `undefined` or `false` when the pause is no longer that. */
  readonly run: (store: Store, seen: PauseSeen) => Promise<unknown>;
}

/** Every write of the contract that takes a `seen`. */
const CHECKED_MOVES: Readonly<Record<string, CheckedMove>> = {
  "an answer": { run: resolved },
  "a poll's answer": { before: claimed, run: polledAnswer },
  "a channel's decision at once": {
    run: (store, seen) =>
      store.decideByTenantIdAndPauseId(DEFAULT, PAUSE, DECIDED_ANSWER, MID, seen),
  },
  "a timeout change": {
    run: async (store, seen) =>
      store.changeTimeoutByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        { ...(await changeFromDeadline(store, PAUSE, LATER)), seen },
        MID,
        RECIPIENTS,
      ),
  },
  "a reassignment in place": {
    run: (store, seen) =>
      store.reassignByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        { assignees: ["eve"], seen },
        MID,
        RECIPIENTS,
      ),
  },
  "a reassignment to another pause": {
    run: (store, seen) =>
      store.reassignByTenantIdAndPauseId(
        DEFAULT,
        PAUSE,
        { pauseId: "pause-b", assignees: ["eve"], seen },
        MID,
        RECIPIENTS,
      ),
  },
};

const without = (seen: PauseSeen, key: keyof PauseSeen): PauseSeen => {
  const rest = { ...seen };
  Reflect.deleteProperty(rest, key);
  return rest;
};

/** The pause as somebody saw it while it was for others: one of the three fields changed at a time. */
const SEEN_FOR_OTHERS: Readonly<Record<string, (seen: PauseSeen) => PauseSeen>> = {
  "other persons": (seen) => ({ ...seen, assignees: ["bob"] }),
  "other groups": (seen) => ({ ...seen, assigneeGroups: ["C-1"] }),
  "no group": (seen) => without(seen, "assigneeGroups"),
  "another organisation": (seen) => ({ ...seen, assigneeOrgId: "T-2" }),
  "no organisation": (seen) => without(seen, "assigneeOrgId"),
};

export const ASSIGNMENT_SEEN_CASES: readonly ContractCase<Store>[] = Object.entries(
  CHECKED_MOVES,
).map(([what, { before, run }]) => ({
  name: `#1520: ${what} over a pause seen for other persons, groups or another organisation changes nothing; over what it is now it does`,
  run: async ({ first, second }: ContractInstances<Store>): Promise<void> => {
    await openedForTeam(first);
    await before?.(first);
    const now = await seenNow(second, PAUSE);
    const asItWas = await readTeam(first);
    for (const [who, seenFor] of Object.entries(SEEN_FOR_OTHERS)) {
      expect([undefined, false], `seen for ${who}`).toContain(await run(second, seenFor(now)));
      expect(await readTeam(first), `seen for ${who}`).toStrictEqual(asItWas);
    }
    const done = await run(second, now);
    expect(done).not.toBe(false);
    expect(done).toBeDefined();
  },
}));
