/**
 * #1615: `scheduleContract` catches a store that is wrong in one point — each of the review's seventeen, a document store
 * that loses an operator's pause among them — and the store they are made of passes it whole.
 */
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import type { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { withTarget, type ContractTarget } from "../../src/testing/contracts/instance-context.js";
import { scheduleActiveCases } from "../../src/testing/contracts/schedule-active.cases.js";
import { scheduleClaimCases } from "../../src/testing/contracts/schedule-claim.cases.js";
import { scheduleDeclareCases } from "../../src/testing/contracts/schedule-declare.cases.js";
import { scheduleErasureCases } from "../../src/testing/contracts/schedule-erasure.cases.js";
import { scheduleFireCases } from "../../src/testing/contracts/schedule-fire.cases.js";
import { scheduleGiveUpCases } from "../../src/testing/contracts/schedule-give-up.cases.js";
import { schedulePauseCases } from "../../src/testing/contracts/schedule-pause.cases.js";
import { scheduleRaceCases } from "../../src/testing/contracts/schedule-race.cases.js";
import { scheduleRetimeCases } from "../../src/testing/contracts/schedule-retime.cases.js";
import { scheduleSettleCases } from "../../src/testing/contracts/schedule-settle.cases.js";
import { scheduleSinceCases } from "../../src/testing/contracts/schedule-since.cases.js";
import { scheduleSkippedCases } from "../../src/testing/contracts/schedule-skipped.cases.js";
import { scheduleTakeoverCases } from "../../src/testing/contracts/schedule-takeover.cases.js";
import {
  BROKEN,
  PauseWithoutToken,
  type Breakage,
} from "../fixtures/contracts/schedule-broken-stores.js";
import {
  ComparesRevision,
  ComparesTokenAlone,
} from "../fixtures/contracts/schedule-document-stores.js";

const CASES = [
  ...[...scheduleDeclareCases(), ...scheduleRetimeCases(), ...scheduleClaimCases()],
  ...[...scheduleFireCases(), ...scheduleSettleCases(), ...scheduleTakeoverCases()],
  ...[...schedulePauseCases(), ...scheduleErasureCases(), ...scheduleGiveUpCases()],
  ...scheduleSinceCases(),
  ...scheduleRaceCases(),
  ...scheduleSkippedCases(),
  ...scheduleActiveCases(),
];

/** The contract's target whose two instances share a memory, each made by `storeOf`. */
function targetOf(
  Store: typeof InMemoryScheduleRepository,
  breakage?: Breakage,
): ContractTarget<ScheduleRepository> {
  let database = new InMemoryDatabase();
  return {
    name: "a store in memory",
    reset: () => {
      database = new InMemoryDatabase();
    },
    instance: ({ storeClock }) => {
      const store = new Store(database, storeClock);
      breakage?.(store, database);
      return store;
    },
  };
}

/** The names of the cases the target fails. */
async function failedBy(target: ContractTarget<ScheduleRepository>): Promise<readonly string[]> {
  const failed: string[] = [];
  for (const { name, run } of CASES)
    await withTarget(target, run)().catch(() => {
      failed.push(name);
    });
  return failed;
}

describe("#1615: scheduleContract and stores that are wrong", () => {
  it("passes the store they are made of", async () => {
    expect(await failedBy(targetOf(InMemoryScheduleRepository))).toEqual([]);
  });

  it.each(Object.entries(BROKEN))("fails a store where %s", async (_name, breakage) => {
    expect(await failedBy(targetOf(InMemoryScheduleRepository, breakage))).not.toEqual([]);
  });

  it("fails a document store whose pause leaves the token as it was: a reservation beside it undoes the pause", async () => {
    expect(await failedBy(targetOf(PauseWithoutToken))).toContain(
      "a pause racing with a reservation and with a commit is never lost",
    );
  });

  it("fails a document store that compares the token alone, in every race with a claim's holder and nowhere else", async () => {
    expect(await failedBy(targetOf(ComparesTokenAlone))).toEqual(
      scheduleRaceCases().map(({ name }) => name),
    );
  });

  it("passes the same store when it compares a revision that every write moves", async () => {
    expect(await failedBy(targetOf(ComparesRevision))).toEqual([]);
  });
});
