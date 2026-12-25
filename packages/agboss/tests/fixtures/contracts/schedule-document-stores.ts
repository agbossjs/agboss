import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import {
  claimSchedulesStep,
  declareSchedulesStep,
  giveUpScheduleStep,
  pauseScheduleStep,
  reserveScheduleStep,
  type ScheduleRow,
  type ScheduleTables,
} from "../../../src/infrastructure/schedule-store-steps.js";
import type { ScheduleRepository } from "../../../src/infrastructure/schedule.repository.js";

/** One round trip to a database. */
const roundTrip = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const keyOf = ({ record: { application, schedule } }: ScheduleRow): string =>
  JSON.stringify([application, schedule]);

type VersionOf = (row: ScheduleRow | undefined) => unknown;

/**
 * A document store without row locks (#1615): it reads the rows, runs the framework's step a round trip later, and replaces a
 * document only where `versionOf` it is what it read; else it runs the whole step again.
 */
const documentStoreOf = (versionOf: VersionOf): typeof InMemoryScheduleRepository =>
  class DocumentStore extends InMemoryScheduleRepository {
    readonly #database: InMemoryDatabase;
    readonly #clock: ConstructorParameters<typeof InMemoryScheduleRepository>[1];

    constructor(...given: ConstructorParameters<typeof InMemoryScheduleRepository>) {
      super(...given);
      [this.#database, this.#clock] = given;
    }

    async #compared<T>(step: (tables: ScheduleTables) => T): Promise<T> {
      const { schedules, scheduleErasedTenants, scheduleFires } = this.#database;
      const read = new Map(schedules);
      const saved = new Map<string, ScheduleRow>();
      await roundTrip();
      const outcome = step({
        rowsOf: (application) =>
          [...read.values()].filter(({ record }) => record.application === application),
        rowAt: ({ application, schedule }) => read.get(JSON.stringify([application, schedule])),
        save: (row) => {
          saved.set(keyOf(row), row);
        },
        firedAt: ({ application, schedule }, slotAt) =>
          scheduleFires.get(JSON.stringify([application, schedule, slotAt.getTime()])),
        saveFire: () => {
          throw new Error("a commit is the memory's own");
        },
        isErasedTenant: (tenantId) => scheduleErasedTenants.has(tenantId),
        isErasedTree: () => false,
      });
      for (const key of saved.keys())
        if (versionOf(schedules.get(key)) !== versionOf(read.get(key))) return this.#compared(step);
      for (const [key, row] of saved) schedules.set(key, row);
      return outcome;
    }

    override declare(
      ...[application, definitions, build, { rolledBack = [] } = {}]: Parameters<
        ScheduleRepository["declare"]
      >
    ): ReturnType<ScheduleRepository["declare"]> {
      return this.#compared((tables) => {
        const declarer = { application, build, rolledBack, now: this.#clock.now() };
        return declareSchedulesStep(tables, declarer, definitions);
      });
    }

    override claimDue(
      ...[application, options]: Parameters<ScheduleRepository["claimDue"]>
    ): ReturnType<ScheduleRepository["claimDue"]> {
      return this.#compared((tables) =>
        claimSchedulesStep(tables, application, options, this.#clock.now()),
      );
    }

    override reserveFire(
      ...[claim, fire]: Parameters<ScheduleRepository["reserveFire"]>
    ): ReturnType<ScheduleRepository["reserveFire"]> {
      return this.#compared((tables) => reserveScheduleStep(tables, claim, fire));
    }

    override giveUpReservation(
      ...[claim]: Parameters<ScheduleRepository["giveUpReservation"]>
    ): ReturnType<ScheduleRepository["giveUpReservation"]> {
      return this.#compared((tables) => giveUpScheduleStep(tables, claim));
    }

    override pause(
      ...[key, reason, expectedTenantId]: Parameters<ScheduleRepository["pause"]>
    ): ReturnType<ScheduleRepository["pause"]> {
      return this.#compared((tables) => pauseScheduleStep(tables, key, reason, expectedTenantId));
    }
  };

/** `replaceOne({ _id, claim_token })`: a reservation leaves the token as it was, so a rival's write takes it away. */
export const ComparesTokenAlone = documentStoreOf((row) => row?.token);

/** `replaceOne({ _id, revision })`: every write makes another row, so the row itself stands for its revision. */
export const ComparesRevision = documentStoreOf((row) => row);
