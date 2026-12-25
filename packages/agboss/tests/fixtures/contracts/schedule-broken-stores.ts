import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import {
  evaluatedRow,
  pausedRow,
  reservedRow,
  type ScheduleRow,
} from "../../../src/infrastructure/schedule-row.js";
import type {
  CommitEvaluationOutcome,
  PauseScheduleOutcome,
  ReservedFire,
  ReserveFireOutcome,
  ScheduleClaim,
  ScheduleEvaluation,
  ScheduleKey,
  ScheduleRecord,
} from "../../../src/infrastructure/schedule.repository.js";

/** Schedule stores that are wrong in one point each (#1615): what `scheduleContract` has to catch. */

/** Breaks a store built on `database`. */
export type Breakage = (store: InMemoryScheduleRepository, database: InMemoryDatabase) => void;

type Rows = ReadonlyMap<string, ScheduleRow>;
type Method =
  | "declare"
  | "claimDue"
  | "reserveFire"
  | "commitEvaluation"
  | "giveUpReservation"
  | "pause"
  | "nameActive"
  | "eraseData";

/** What a wrong store writes over a row it has just written; `undefined` = the row is right. */
type Miswriting = (
  now: ScheduleRow,
  was: ScheduleRow,
) => { readonly record?: Partial<ScheduleRecord>; readonly row?: Partial<ScheduleRow> } | undefined;

/** After `method`, each row that was there before is written wrongly. */
const after =
  (method: Method, miswrite: Miswriting): Breakage =>
  (store, database) => {
    const real: (...given: never[]) => Promise<unknown> = store[method].bind(store);
    const broken = async (...given: never[]): Promise<unknown> => {
      const old: Rows = new Map(database.schedules);
      const outcome = await real(...given);
      for (const [key, now] of database.schedules) {
        const was = old.get(key);
        const wrong = was === undefined ? undefined : miswrite(now, was);
        if (wrong !== undefined)
          database.schedules.set(key, {
            ...{ ...now, ...wrong.row },
            record: { ...now.record, ...wrong.record },
          });
      }
      return outcome;
    };
    Reflect.set(store, method, broken);
  };

/** The claim of before is still there, as if the write had not ended it. */
const claimOf = ({ token, claimedBy, claimedUntil }: ScheduleRow) => ({
  row: { token, claimedBy, claimedUntil },
});

/** What a declaration may change under a running claim. */
type Declared = "tenantId" | "isEnabled" | "cadence" | "calendar" | "start" | "workflow";

/** A declaration that changes `fields` and leaves the claim running. */
const claimOutlives = (...fields: readonly Declared[]): Breakage =>
  after("declare", ({ record }, was) =>
    fields.some((field) => record[field] !== was.record[field]) ? claimOf(was) : undefined,
  );

/** A run is named with no look at `field`: as if the caller had said what the row has. */
const namesOver =
  (field: "instead" | "tenantId"): Breakage =>
  (store, database) => {
    const real = store.nameActive.bind(store);
    store.nameActive = (key, run) => {
      const row = [...database.schedules.values()].find(
        ({ record }) => record.schedule === key.schedule,
      );
      if (row === undefined) return real(key, run);
      const { activeExecutionId: instead, tenantId } = row.record;
      return real(key, { ...run, [field]: { instead, tenantId }[field] });
    };
  };

const ignoresExpectedTenant =
  (method: "pause" | "resume"): Breakage =>
  (store) => {
    if (method === "pause") {
      const real = store.pause.bind(store);
      store.pause = (key, reason) => real(key, reason);
    } else {
      const real = store.resume.bind(store);
      store.resume = (key, { catchesUp }) => real(key, { catchesUp });
    }
  };

/** `field` keeps what it had after `method`, as when a store leaves an `undefined` out of its update. */
const keeps = (method: Method, field: keyof ScheduleRecord): Breakage =>
  after(method, ({ record }, was) =>
    record[field] === undefined ? { record: { [field]: was.record[field] } } : undefined,
  );

const fireKeyOf = ({ application, schedule }: ScheduleKey, { slotAt }: ReservedFire): string =>
  JSON.stringify([application, schedule, slotAt.getTime()]);

/** A fire that is reserved already is confirmed to whoever names it, with no look at the claim. */
const confirmsWithoutClaim: Breakage = (store, database) => {
  const real = store.reserveFire.bind(store);
  store.reserveFire = async (claim, fire) => {
    const isReserved = [...database.schedules.values()].some(
      ({ record }) => record.reserved?.executionId === fire.executionId,
    );
    const outcome = await real(claim, fire);
    return outcome.kind === "claim-lost" && isReserved ? { kind: "reserved" } : outcome;
  };
};

/** A slot whose fire was given up is written down as one that fired. */
const givenUpInLedger: Breakage = (store, database) => {
  const real = store.commitEvaluation.bind(store);
  store.commitEvaluation = async (claim, evaluation) => {
    const outcome = await real(claim, evaluation);
    const { givenUp } = evaluation;
    if (outcome === "committed" && givenUp !== undefined) {
      const { application, schedule } = claim;
      database.scheduleFires.set(fireKeyOf(claim, givenUp), {
        ...{ application, schedule, tenantId: "t-1", executionId: givenUp.executionId },
        slotAt: givenUp.slotAt.getTime(),
      });
    }
    return outcome;
  };
};

const unknownBuildSequence: Breakage = (store, database) => {
  const real = store.claimDue.bind(store);
  store.claimDue = (application, options) => {
    const same = [...database.schedules.values()].find(
      ({ record }) => record.build?.buildSequence === options.build?.buildSequence,
    );
    return real(application, { ...options, build: same?.record.build ?? options.build });
  };
};

const ledgerBeforeClaim: Breakage = (store, database) => {
  const real = store.commitEvaluation.bind(store);
  store.commitEvaluation = (claim, evaluation) => {
    const { fired } = evaluation;
    if (fired !== undefined && !database.scheduleFires.has(fireKeyOf(claim, fired))) {
      const { application, schedule } = claim;
      const { executionId } = fired;
      database.scheduleFires.set(fireKeyOf(claim, fired), {
        ...{ application, schedule, tenantId: "t-1", executionId },
        slotAt: fired.slotAt.getTime(),
      });
    }
    return real(claim, evaluation);
  };
};

const ledgerForgetsReserved: Breakage = (store, database) => {
  const real = store.commitEvaluation.bind(store);
  store.commitEvaluation = async (claim, evaluation) => {
    const row = [...database.schedules.values()].find(
      ({ record }) => record.schedule === claim.schedule,
    );
    const outcome = await real(claim, evaluation);
    if (row?.record.reserved !== undefined && evaluation.fired !== undefined)
      database.scheduleFires.delete(fireKeyOf(claim, evaluation.fired));
    return outcome;
  };
};

/** Nobody looks at a schedule for its reservation alone. */
const isSlotDue = ({ reserved, nextFireAt, bufferedSlotAt }: ScheduleRecord, now: Date): boolean =>
  reserved === undefined ||
  bufferedSlotAt !== undefined ||
  (nextFireAt !== undefined && nextFireAt <= now);

const reservationNotClaimed: Breakage = (store) => {
  const real = store.claimDue.bind(store);
  store.claimDue = async (application, options) =>
    (await real(application, options)).filter(({ record, claimedAt }) =>
      isSlotDue(record, claimedAt),
    );
};

const reservationNotCounted: Breakage = (store, database) => {
  store.countDue = async (application) =>
    [...database.schedules.values()].filter(
      ({ record }) =>
        record.application === application && record.reserved === undefined && !record.isPaused,
    ).length;
};

/** The roots the retention must keep, without those of the rows `isLeftOut` names. */
const keepsNotAll =
  (isLeftOut: (record: ScheduleRecord) => boolean): Breakage =>
  (store, database) => {
    store.findReservedRoots = async () =>
      [...database.schedules.values()].flatMap(({ record }) =>
        record.reserved === undefined || isLeftOut(record) ? [] : [record.reserved],
      );
  };

/** The decision is not on the row afterwards. */
const undecided: Miswriting = ({ record: { reserved } }) =>
  reserved === undefined ? undefined : { record: { reserved: { ...reserved, isGivenUp: false } } };

/** Whoever has the key gives the reservation up, its claim long lost. */
const givesUpWithoutClaim: Breakage = (store, database) => {
  const real = store.giveUpReservation.bind(store);
  store.giveUpReservation = (claim) => {
    const token = database.schedules.get(keyOf(claim))?.token ?? claim.token;
    return real({ ...claim, token });
  };
};

/** The claimer is told an end of its claim that is not the row's. */
const claimedForLonger: Breakage = (store) => {
  const real = store.claimDue.bind(store);
  store.claimDue = async (application, options) =>
    (await real(application, options)).map((one) => ({
      ...one,
      claimedUntil: new Date(one.claimedUntil.getTime() + 1),
    }));
};

/** The reservation without the slots it skipped. */
const unskipped: Miswriting = ({ record: { reserved } }) =>
  reserved === undefined ? undefined : { record: { reserved: { ...reserved, skipped: {} } } };

/** Whoever finishes a reservation writes its own count over the first one. */
const countsAnew: Breakage = (store, database) => {
  const real = store.reserveFire.bind(store);
  store.reserveFire = async (claim, fire) => {
    const outcome = await real(claim, fire);
    const row = database.schedules.get(keyOf(claim));
    if (outcome.kind === "reserved" && row?.record.reserved !== undefined) {
      const reserved = { ...row.record.reserved, skipped: fire.skipped ?? {} };
      database.schedules.set(keyOf(claim), { ...row, record: { ...row.record, reserved } });
    }
    return outcome;
  };
};

/** The passed-over slot without those that came after it. */
const restless: Miswriting = ({ record: { passedRest } }) =>
  passedRest === undefined ? undefined : { record: { passedRest: undefined } };

/** The slots without a number are not kept. */
const uncountedLost: Miswriting = ({ record: { reserved } }) =>
  reserved === undefined
    ? undefined
    : { record: { reserved: { ...reserved, uncounted: undefined } } };

/** The span of a slot that waited over a change begins at the slot. */
const sinceForgotten: Miswriting = ({ record: { passedRest } }) =>
  passedRest === undefined
    ? undefined
    : { record: { passedRest: { ...passedRest, since: undefined } } };

/** A column a reason: one that has none is lost. */
const knownReasons: Miswriting = ({ record: { reserved } }) => {
  if (reserved === undefined) return undefined;
  const { misfire = 0, overlap = 0 } = reserved.skipped;
  return { record: { reserved: { ...reserved, skipped: { misfire, overlap } } } };
};

const movesOnAgain: Breakage = (store, database) => {
  const real = store.reserveFire.bind(store);
  store.reserveFire = async (claim, fire) => {
    const outcome = await real(claim, fire);
    const row = database.schedules.get(keyOf(claim));
    if (outcome.kind === "reserved" && row !== undefined && fire.next !== undefined) {
      const record = { ...row.record, ...{ search: undefined, ...fire.next } };
      database.schedules.set(keyOf(claim), { ...row, record });
    }
    return outcome;
  };
};

const droppedAlone: Breakage = (store) => {
  const real = store.declare.bind(store);
  store.declare = async (...given) => {
    const outcome = await real(...given);
    return { ...outcome, dropped: outcome.dropped.map((one) => ({ ...one, rest: undefined })) };
  };
};

const keyOf = ({ application, schedule }: ScheduleKey): string =>
  JSON.stringify([application, schedule]);

/** One round trip to a database. */
const roundTrip = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * A document store that reads a row, works out the next one and replaces the document whole, the token it read in the
 * filter: right as long as whoever writes moves the token. Its pause does not.
 */
export class PauseWithoutToken extends InMemoryScheduleRepository {
  readonly #documents: Map<string, ScheduleRow>;

  constructor(
    database: InMemoryDatabase,
    clock: ConstructorParameters<typeof InMemoryScheduleRepository>[1],
  ) {
    super(database, clock);
    this.#documents = database.schedules;
  }

  /** `replaceOne({ _id, claim_token }, next)`: whether it matched. */
  #replaced(key: ScheduleKey, token: number, next: ScheduleRow): boolean {
    if (this.#documents.get(keyOf(key))?.token !== token) return false;
    this.#documents.set(keyOf(key), next);
    return true;
  }

  override async reserveFire(
    claim: ScheduleClaim,
    fire: ReservedFire,
  ): Promise<ReserveFireOutcome> {
    const row = this.#documents.get(keyOf(claim));
    await roundTrip();
    const next = row?.token === claim.token ? reservedRow(row, fire) : undefined;
    if (next === undefined) return super.reserveFire(claim, fire);
    return this.#replaced(claim, claim.token, next) ? { kind: "reserved" } : { kind: "claim-lost" };
  }

  override async commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome> {
    const row = this.#documents.get(keyOf(claim));
    await roundTrip();
    if (row?.token !== claim.token) return "claim-lost";
    return this.#replaced(claim, claim.token, evaluatedRow(row, evaluation))
      ? "committed"
      : "claim-lost";
  }

  override async pause(
    key: ScheduleKey,
    reason?: string,
    expectedTenantId?: string,
  ): Promise<PauseScheduleOutcome> {
    const row = this.#documents.get(keyOf(key));
    if (row === undefined || row.record.erasedAt !== undefined)
      return super.pause(key, reason, expectedTenantId);
    if (expectedTenantId !== undefined && row.record.tenantId !== expectedTenantId)
      return "unknown";
    await roundTrip();
    const next = { ...row, record: pausedRow(row, reason).record };
    return this.#replaced(key, row.token, next)
      ? "updated"
      : this.pause(key, reason, expectedTenantId);
  }
}

const wholeSeconds = (at: Date | undefined): Date | undefined =>
  at === undefined ? undefined : new Date(Math.floor(at.getTime() / 1000) * 1000);

export const BROKEN: Readonly<Record<string, Breakage>> = {
  "a redeclaration drops the reservation": after("declare", () => ({
    record: { reserved: undefined },
  })),
  "a move to another tenant drops the reservation": after("declare", ({ record }, was) =>
    record.tenantId === was.record.tenantId ? undefined : { record: { reserved: undefined } },
  ),
  "a moved reservation becomes the new tenant's": after("declare", ({ record }) => {
    const { reserved, tenantId } = record;
    return reserved === undefined ? undefined : { record: { reserved: { ...reserved, tenantId } } };
  }),
  "a move to another tenant does not end the claim": claimOutlives("tenantId"),
  "a disabled schedule keeps its running claim": claimOutlives("isEnabled"),
  "a changed cadence does not end the claim": claimOutlives("cadence"),
  "a changed calendar does not end the claim": claimOutlives("calendar"),
  "a changed start or workflow does not end the claim": claimOutlives("start", "workflow"),
  "an unfinished reservation alone is not due": reservationNotClaimed,
  "countDue leaves reservations out": reservationNotCounted,
  "a held reservation is not named to the retention": keepsNotAll(
    ({ reserved }) => reserved?.isHeld === true,
  ),
  "another application's reservation is not named to the retention": keepsNotAll(
    ({ application }) => application !== "contract-application",
  ),
  "a buffered slot is never cleared": keeps("commitEvaluation", "bufferedSlotAt"),
  "a next slot of none is left as it was": keeps("commitEvaluation", "nextFireAt"),
  "the end of a search is left as it was": keeps("commitEvaluation", "search"),
  "a passed-over slot is never cleared": keeps("commitEvaluation", "passedSlotAt"),
  "claims compare the build's sequence, not its id": unknownBuildSequence,
  "a commit with a lost claim still writes the ledger": ledgerBeforeClaim,
  "a commit forgets the ledger row when a slot was reserved": ledgerForgetsReserved,
  "times are kept in whole seconds": after("commitEvaluation", ({ record }) => ({
    record: { nextFireAt: wholeSeconds(record.nextFireAt) },
  })),
  "the last slot goes back with the clock": after("commitEvaluation", ({ record }) => ({
    record: { lastSlotAt: record.lastSlotAt && new Date(record.lastSlotAt.getTime() - 60_000) },
  })),
  "an erasure of a tenant leaves the active execution's id": keeps(
    "eraseData",
    "activeExecutionId",
  ),
  "an erasure leaves the buffered slot": keeps("eraseData", "bufferedSlotAt"),
  "a second erasure moves erased_at": after("eraseData", ({ record }) =>
    record.erasedAt === undefined
      ? undefined
      : { record: { erasedAt: new Date(record.erasedAt.getTime() + 1) } },
  ),
  "a run started by hand does not end the claim": after("nameActive", (_now, was) => claimOf(was)),
  "a run started by hand takes any run's place": namesOver("instead"),
  "a run started by hand is named in another tenant's schedule": namesOver("tenantId"),
  "a run started by hand lifts the pause": after("nameActive", () => ({
    record: { isPaused: false },
  })),
  "a run started by hand forgets the reservation": after("nameActive", () => ({
    record: { reserved: undefined },
  })),
  "a run started by hand is answered and not written": after("nameActive", (_now, was) => ({
    record: { activeExecutionId: was.record.activeExecutionId },
  })),
  "a reserved fire is confirmed under a lost claim": confirmsWithoutClaim,
  "a slot that was given up counts as fired": givenUpInLedger,
  "a pause ignores the expected tenant": ignoresExpectedTenant("pause"),
  "a resume ignores the expected tenant": ignoresExpectedTenant("resume"),
  "a pause does not end the claim": after("pause", (_now, was) => claimOf(was)),
  "a commit does not end the claim": after("commitEvaluation", (_now, was) => claimOf(was)),
  "a give-up is answered and not written": after("giveUpReservation", undecided),
  "a give-up asks for no claim": givesUpWithoutClaim,
  "a give-up ends the claim": after("giveUpReservation", ({ token }) => ({
    row: { token: token + 1 },
  })),
  "a redeclaration forgets the give-up": after("declare", undecided),
  "a pause forgets the give-up": after("pause", undecided),
  "a claim says a wrong end": claimedForLonger,
  "a reservation leaves the next slot where it was": after("reserveFire", (_now, { record }) => {
    const { nextFireAt, nextSlotAt, search } = record;
    return { record: { nextFireAt, nextSlotAt, search } };
  }),
  "a reservation made again moves the schedule on": movesOnAgain,
  "a reservation drops the reasons it does not know": after("reserveFire", knownReasons),
  "a changed cadence forgets until when the old slots came": after("declare", restless),
  "a commit forgets it for a passed-over slot it keeps": after("commitEvaluation", restless),
  "a dropped slot is answered without those after it": droppedAlone,
  "a reservation forgets the slots it skipped": after("reserveFire", unskipped),
  "a redeclaration forgets the slots a reservation skipped": after("declare", unskipped),
  "a reservation made again takes the new count": countsAnew,
  "a reservation forgets the slots without a number": after("reserveFire", uncountedLost),
  "a redeclaration forgets the slots without a number": after("declare", uncountedLost),
  "the time of a change of the slots stays the first one's": after("declare", (_now, was) => ({
    record: { cadenceSince: was.record.cadenceSince },
  })),
  "any declaration moves the time of the change": after("declare", ({ record }) => ({
    record: { cadenceSince: record.nextFireAt },
  })),
  "a commit forgets the time of the change": after("commitEvaluation", () => ({
    record: { cadenceSince: undefined },
  })),
  "a slot that waited over a change says nothing of it": after("declare", sinceForgotten),
  "a commit keeps the reservation": keeps("commitEvaluation", "reserved"),
};
