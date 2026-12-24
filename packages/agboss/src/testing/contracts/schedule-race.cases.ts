import { expect } from "vitest";
import type {
  ScheduleClaim,
  ScheduleRecord,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import { minutes } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  claimedNow,
  claimOf,
  declared,
  FIRE,
  goingOn,
  KEY,
  recordIn,
  reservedIn,
} from "./schedule-data.js";

/**
 * The two writes of a claim's holder that leave the token as it is, beside a write of somebody else (#1615): what was answered
 * is on the row afterwards. A store that writes a whole row where its token is still the one it read takes the reservation
 * away, and then no row names a root that is in the queue; it has to lock the row, or to compare a revision every write moves.
 */

/** Claims long run out, so that the next claimer is a rival as well. */
const OVERDUE = minutes(2);
const ROUNDS = 6;

const RIVALS: Readonly<Record<string, (store: ScheduleRepository) => Promise<unknown>>> = {
  "a pause": (store) => store.pause(KEY, "a holiday"),
  "a changed declaration": (store) => declared(store, { cadence: "every 600000 ms" }),
  "the next claimer": (store) => store.claimDue(APPLICATION, claimOf({ instanceId: "rival" })),
};

interface HolderWrite {
  readonly name: string;
  /** The answer that says it was written; any other is a lost claim. */
  readonly written: string;
  readonly prepare: (store: ScheduleRepository) => Promise<ScheduleClaim>;
  readonly write: (store: ScheduleRepository, claim: ScheduleClaim) => Promise<string>;
  readonly isOnRow: (record: ScheduleRecord) => boolean;
}

const HOLDER_WRITES: readonly HolderWrite[] = [
  {
    name: "a reservation",
    written: "reserved",
    prepare: async (store) => {
      await declared(store);
      return (await claimedNow(store)).claim;
    },
    write: async (store, claim) => (await store.reserveFire(claim, FIRE)).kind,
    isOnRow: ({ reserved }) => reserved?.executionId === FIRE.executionId,
  },
  {
    name: "the giving up of a reservation",
    written: "given-up",
    prepare: (store) => reservedIn(store),
    write: (store, claim) => store.giveUpReservation(claim),
    isOnRow: ({ reserved }) => reserved?.isGivenUp === true,
  },
];

/** Ends the round: whatever is reserved is settled, and nothing is paused or claimed. */
async function settled(store: ScheduleRepository, clock: VirtualClock): Promise<void> {
  await clock.advance(OVERDUE);
  await store.resume(KEY, { catchesUp: false });
  const { claim, record } = await claimedNow(store);
  const givenUp = record.reserved === undefined ? {} : { givenUp: FIRE };
  expect(await store.commitEvaluation(claim, goingOn(0, givenUp))).toBe("committed");
}

const raceOf = (
  { name, written, prepare, write, isOnRow }: HolderWrite,
  [rivalName, rival]: readonly [string, (store: ScheduleRepository) => Promise<unknown>],
): ContractCase<ScheduleRepository> => ({
  name: `${name} racing with ${rivalName} is on the row when it was answered, whichever came first`,
  run: async ({ clock, first, second }) => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const claim = await prepare(first);
      await clock.advance(OVERDUE);

      // both orders: a rival that starts later may still have read the row before the holder's write
      const isHolderFirst = round % 2 === 0;
      const early = isHolderFirst ? undefined : rival(second);
      const writing = write(first, claim);
      const [answered] = await Promise.all([writing, early ?? rival(second)]);

      expect([written, "claim-lost"]).toContain(answered);
      expect(isOnRow(await recordIn(second)), `answered ${answered}`).toBe(answered === written);
      await settled(first, clock);
    }
  },
});

export const scheduleRaceCases = (): readonly ContractCase<ScheduleRepository>[] =>
  HOLDER_WRITES.flatMap((holder) => Object.entries(RIVALS).map((rival) => raceOf(holder, rival)));
