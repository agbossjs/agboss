import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import { SWEEP_EVERY } from "../../../src/infrastructure/recovery.js";
import { ScheduleRepository } from "../../../src/infrastructure/schedule.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteScheduleRepository } from "../../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import {
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../../src/schedules/schedule-policies.js";
import type { ScheduleOptions } from "../../../src/index.js";
import type { TestApp } from "../../../src/testing/index.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import { ClockSkew } from "../../../src/testing/clock-skew.js";
import type { TestInstanceOptions } from "../../../src/testing/instances.js";
import { ExecutionRole } from "../../../src/app/execution-role.js";
import { minutes, ms, seconds } from "../../../src/units/index.js";
import type { Draws } from "../../app/support/root-queue-search-stores.js";
import { EVERY_FIVE, pass, runs } from "../fixtures/firing.application.js";
import { FaultyStores, LONGEST_STALL } from "./firing-search-stores.js";

/**
 * One trial of the random search of the schedules' firing (#1615): three workers, their clocks apart, over one set of stores that fail (`FaultyStores`),
 * runs that last, outages of any length, an operator who pauses and resumes, an erasure of the tenant. Then the faults end and
 * two quiet slots pass: what must hold is checked at rest (`firing-search-problems.ts`).
 */

export type TrialPolicies = Required<
  Pick<ScheduleOptions, "overlapPolicy" | "misfirePolicy" | "misfireGrace">
>;

/** The policies of a trial's schedule: drawn before the application is built. */
export const policiesOf = (draws: Draws): TrialPolicies => ({
  overlapPolicy: Object.values(ScheduleOverlapPolicy)[draws.pick(3)] ?? ScheduleOverlapPolicy.Skip,
  misfirePolicy: draws.chance(0.3)
    ? ScheduleMisfirePolicy.CatchUpOne
    : ScheduleMisfirePolicy.FireLatestWithinGrace,
  misfireGrace: draws.chance(0.5) ? seconds(20) : minutes(15),
});

/** How far the clock of an instance is off the stores': within it a slot may fire before the others see it due. */
export const SKEW = seconds(40);

/** Three workers, each with a clock of its own: a slot fires at one's nine o'clock, and comes round again at another's. */
export const workersOf = (draws: Draws): readonly TestInstanceOptions[] =>
  Array.from({ length: 3 }, () => {
    const by = ms(draws.pick(SKEW));
    const clockSkew = draws.chance(0.5) ? ClockSkew.ahead(by) : ClockSkew.behind(by);
    return {
      role: ExecutionRole.Worker,
      clockSkew: draws.chance(0.4) ? ClockSkew.None : clockSkew,
    };
  });

export const KEY = { application: "scheduled-application", schedule: EVERY_FIVE.name };

/** A pause of the operator: no slot between its two instants may run. */
export interface PausedSpan {
  readonly from: number;
  readonly to: number;
  readonly catchesUp: boolean;
}

export interface FiringTrial {
  readonly stores: FaultyStores;
  readonly pauses: readonly PausedSpan[];
  /** When the tenant's erasure was done, if it was. */
  readonly erasedAt: number | undefined;
  /** When the faults ended: every slot from here on fires on time. */
  readonly calmFrom: number;
}

const SCHEDULE_CALLS = [
  "claimDue",
  "reserveFire",
  "commitEvaluation",
  "holdReservation",
  "giveUpReservation",
  "declare",
] as const;
const QUEUE_CALLS = ["enqueue", "withdrawQueuedByExecutionId"] as const;
const LEASE_CALLS = ["requestCancel"] as const;

const CALLS: readonly (readonly [object, readonly string[]])[] = [
  [InMemoryScheduleRepository.prototype, SCHEDULE_CALLS],
  [SqliteScheduleRepository.prototype, SCHEDULE_CALLS],
  [InMemoryRootExecutionQueueRepository.prototype, QUEUE_CALLS],
  [SqliteRootExecutionQueueRepository.prototype, QUEUE_CALLS],
  [InMemoryExecutionLeaseRepository.prototype, LEASE_CALLS],
  [SqliteExecutionLeaseRepository.prototype, LEASE_CALLS],
];

class Operator {
  readonly pauses: PausedSpan[] = [];
  #pausedAt: number | undefined;

  constructor(
    private readonly store: ScheduleRepository,
    private readonly clock: VirtualClock,
    private readonly stores: FaultyStores,
  ) {}

  async pausesOrResumes(catchesUp: boolean): Promise<void> {
    const now = this.clock.now();
    if (this.#pausedAt === undefined) {
      if ((await this.store.pause(KEY)) !== "updated") return;
      this.#pausedAt = now.getTime();
      this.stores.tell("the operator pauses it");
      return;
    }
    await this.store.resume(KEY, { catchesUp });
    this.pauses.push({ from: this.#pausedAt, to: now.getTime(), catchesUp });
    this.#pausedAt = undefined;
    this.stores.tell(`the operator resumes it, catch-up ${String(catchesUp)}`);
  }

  async ends(): Promise<void> {
    if (this.#pausedAt !== undefined) await this.pausesOrResumes(false);
  }
}

/** What a trial runs on; `signal` is its test's: aborted once vitest gave the test up. */
export interface TrialSetup {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly signal: AbortSignal;
}

/** A stretch of the trial's time: seconds, minutes, or an outage in which every process is frozen. */
async function timePasses(
  draws: Draws,
  { clock, signal }: TrialSetup,
  stores: FaultyStores,
): Promise<void> {
  signal.throwIfAborted();
  if (draws.chance(0.12)) {
    const outage = minutes(1 + draws.pick(90));
    stores.tell(`an outage of ${String(outage / 60_000)} min`);
    await clock.advance(outage);
    return;
  }
  await pass(clock, seconds(5 + draws.pick(draws.chance(0.4) ? 300 : 40)), signal);
}

/**
 * The tenant erased, asked again every minute while a store fails or a worker still runs, as an operator does; when it was done.
 * Each ask marks every tree of the tenant, twice: at the worst rate of failures none of them would ever get through, so after ten
 * asks the marks work.
 */
async function erases(
  app: TestApp,
  { clock, signal }: TrialSetup,
  stores: FaultyStores,
): Promise<number> {
  stores.tell("the tenant is erased");
  for (let asked = 0; asked < 60; asked += 1) {
    if (asked === 10) stores.heals("requestCancel");
    const answer = { status: "" };
    const erasing = app
      .eraseData({ tenantId: "default" }, { undoDrainTimeout: seconds(1), abandonUndo: true })
      .then(
        ({ status }) => {
          answer.status = status;
        },
        (error: unknown) => {
          answer.status = String(error);
        },
      );
    // a call of it may stall: it goes on once the time it waits for has passed
    const patience = clock.now().getTime() + 2 * LONGEST_STALL;
    while (answer.status === "" && clock.now().getTime() < patience)
      await pass(clock, seconds(5), signal);
    if (answer.status === "") throw new Error(`the erasure hangs:\n${stores.story.join("\n")}`);
    await erasing;
    stores.tell(`the erasure: ${answer.status}`);
    if (answer.status === "completed") return clock.now().getTime();
    await pass(clock, minutes(1), signal);
  }
  throw new Error(`the tenant could not be erased:\n${stores.story.join("\n")}`);
}

export async function firingTrialOf(draws: Draws, setup: TrialSetup): Promise<FiringTrial> {
  const { apps, clock, signal } = setup;
  const [app] = apps;
  if (app === undefined) throw new Error("a trial runs three instances");
  const stores = new FaultyStores(draws, clock);
  runs.clock = clock;
  // Wrap prototypes before ready(): the scheduler starts and calls declare() before ready() returns.
  for (const [proto, ops] of CALLS) stores.wrap(proto, ops);
  for (const one of apps) await one.ready();
  await pass(clock, seconds(10), signal);
  const operator = new Operator(app.resolve(ScheduleRepository), clock, stores);
  const hasOperator = draws.chance(0.4);
  const steps = 25 + draws.pick(20);
  for (let step = 0; step < steps; step += 1) {
    runs.worksFor = draws.chance(0.3) ? minutes(1 + draws.pick(12)) : 0;
    await timePasses(draws, setup, stores);
    if (hasOperator && draws.chance(0.15)) await operator.pausesOrResumes(draws.chance(0.4));
  }
  runs.worksFor = 0;
  const erasedAt = draws.chance(0.15) ? await erases(app, setup, stores) : undefined;
  if (erasedAt === undefined) await operator.ends();
  const calmed = stores.calmed();
  // what stalls or lands late does so now, and the runs that are under way end
  await pass(clock, LONGEST_STALL + minutes(20), signal);
  await calmed;
  const calmFrom = clock.now().getTime();
  stores.tell("calm");
  await pass(clock, minutes(13), signal);
  // a root whose wake was lost with its instance waits for the sweep: none may be judged before one
  const sinceSlot = clock.now().getTime() % minutes(5);
  await pass(clock, minutes(5) - sinceSlot + SKEW + 2 * SWEEP_EVERY, signal);
  return { stores, pauses: operator.pauses, erasedAt, calmFrom };
}
