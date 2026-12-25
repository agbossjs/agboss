import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import type { DroppedSlot } from "../../../src/infrastructure/schedule.repository.js";
import { definedOf } from "../../../src/infrastructure/clock.js";
import { countOfRest } from "../../../src/schedules/slot-rest.js";
import {
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../../src/schedules/schedule-policies.js";
import type { ScheduleMeta } from "../../../src/schedules/schedule.decorator.js";
import { hours, minutes, ms, seconds } from "../../../src/units/index.js";
import type { Draws } from "../../app/support/root-queue-search-stores.js";
import {
  HOLD,
  KEY,
  settled,
  type HeldCall,
  type Moment,
  type WorldInstance,
} from "./firing-world-instance.js";
import type { StoreKind } from "./firing-world-stores.js";
import { FiringWorld, type StartedRun } from "./firing-world.js";
import { SlotCountModel } from "./slot-count-model.js";

/**
 * One seeded trial over the firing world (#1615): instances of several builds that die or stall at any call of a fire, deployments, moves,
 * rollbacks, pauses, cancels, retention, erasures and a clock set back, in any order. The model beside it knows only what was started,
 * what was told and what an operator did; at rest it is the judge.
 */

const EVERY = minutes(5);
const TENANTS = ["default", "latter"] as const;

const CALLS: readonly HeldCall[] = [
  "reserveFire",
  "commitEvaluation",
  "holdReservation",
  "giveUpReservation",
  "enqueue",
  "mark",
  "withdraw",
];

/** What a trial may do beside crashes and time; a steady one keeps its definition and a retimed one all but its cadence, so that every slot can be counted. */
export type TrialKind = "steady" | "retimed" | "changing";

export class WorldTrial {
  readonly world: FiringWorld;
  readonly story: string[] = [];
  readonly problems: string[] = [];
  readonly #held: (() => void)[] = [];
  readonly #running: StartedRun[] = [];
  #instances: WorldInstance[] = [];
  #meta: Partial<ScheduleMeta>;
  #build = 1;
  #isPaused = false;
  #hasMoved = false;
  /** The slots the declarations themselves said were dropped: a second change of the cadence before anyone looked. */
  #droppedByBuilds = 0;
  #erased: string | undefined;
  readonly #slots = new SlotCountModel(Date.parse("2026-01-05T09:05:00.000Z"), EVERY);

  constructor(
    private readonly draws: Draws,
    private readonly kind: TrialKind,
    store: StoreKind,
    hasFiles = false,
  ) {
    this.world = new FiringWorld(store, hasFiles);
    this.#meta = {
      every: EVERY,
      overlapPolicy: this.#one(Object.values(ScheduleOverlapPolicy)),
      misfirePolicy: this.#one(Object.values(ScheduleMisfirePolicy)),
      misfireGrace: this.#one([minutes(1), minutes(15)]),
    };
  }

  #one<T>(of: readonly T[]): T {
    const one = of[this.draws.pick(of.length)];
    if (one === undefined) throw new Error("a draw is from something");
    return one;
  }

  #tell(what: string): void {
    const at = this.world.clock.now().toISOString().slice(0, 19);
    this.story.push(`${at} ${what}`);
  }

  async runs(): Promise<void> {
    await this.#deploys({});
    const steps = 30 + this.draws.pick(40);
    for (let step = 0; step < steps; step += 1) await this.#steps();
    await this.#rests();
    await this.#judged();
  }

  async #steps(): Promise<void> {
    const drawn = this.draws.pick(100);
    if (drawn >= 95) await this.#deploymentComes();
    else if (drawn < 30) await this.#timePasses();
    else if (drawn < 62) await this.#looks();
    else if (drawn < 74) await this.#works();
    else if (drawn < 82) await this.#endsAndIsSwept();
    else if (drawn < 88) await this.#letsGo();
    else if (drawn < 91) await this.#pausesOrResumes();
    else if (drawn < 92) await this.#isTriggeredBesideAReservation();
    else if (drawn < 94) await this.#sweeps();
    else await this.#runIsOverBeforeItIsWrittenDown();
  }

  async #deploymentComes(): Promise<void> {
    if (this.kind === "changing") await this.#changes();
    else if (this.kind === "retimed") await this.#retimes();
  }

  async #timePasses(): Promise<void> {
    const by = this.draws.chance(0.1)
      ? hours(1 + this.draws.pick(30))
      : seconds(5 + this.draws.pick(240));
    await this.world.clock.advance(by);
  }

  /** An instance looks; it may stop at a call of the fire, and a new one of its build takes its place. */
  async #looks(): Promise<void> {
    if (!this.draws.chance(0.35)) return this.#looksAndStops(undefined);
    // a report that is lost with its instance leaves the count of a steady trial short
    const sides = ["before", "after"] as const;
    const drawn: Moment = `${this.#one(sides)} ${this.#one(CALLS)}`;
    await this.#looksAndStops(
      drawn === "after commitEvaluation" ? "before commitEvaluation" : drawn,
    );
  }

  async #looksAndStops(moment: Moment | undefined): Promise<void> {
    const index = this.draws.pick(this.#instances.length);
    const one = this.#instances[index];
    if (one === undefined) return;
    if (moment !== undefined) {
      this.#held.push(one.holds(moment));
      this.#tell(`instance ${String(index)} stops ${moment}`);
      this.#instances[index] = this.#instance(index);
    }
    if (await one.looks()) this.#tell(`instance ${String(index)} looked`);
  }

  /** What chance alone leads to once in a thousand trials: the queue would forget the run that nobody wrote down yet. */
  async #runIsOverBeforeItIsWrittenDown(): Promise<void> {
    await this.world.clock.advance(EVERY);
    await this.#looksAndStops("after enqueue");
    await this.#works();
    await this.#runEnds();
    await this.#sweeps();
    await this.#looks();
  }

  /** As rare by chance: a claimer stalls while it gives a slot up, and the schedule that was disabled fires in time again. */
  async #isDisabledForAMoment(): Promise<void> {
    await this.world.clock.advance(EVERY);
    await this.#looksAndStops(this.#one(["after reserveFire", "before enqueue"]));
    await this.#deploys({ enabled: false });
    const moments = ["before giveUpReservation", "after giveUpReservation", "before mark"] as const;
    await this.#looksAndStops(this.draws.chance(0.3) ? undefined : this.#one(moments));
    await this.#deploys({ enabled: true });
    await this.#looks();
    await this.#works();
    await this.#letsGo();
    await this.#works();
  }

  /** An operator starts a run, now and then while a slot is reserved by an instance that stalled before the queue. */
  async #isTriggeredBesideAReservation(): Promise<void> {
    if (this.#erased !== undefined) return;
    if (this.draws.chance(0.7)) {
      await this.world.clock.advance(EVERY);
      await this.#looksAndStops(this.#one(["after reserveFire", "before enqueue"]));
    }
    const { executionId } = await this.world.triggered();
    this.#tell(`${executionId} is started by hand`);
    if (this.draws.chance(0.5)) await this.#looks();
    if (this.draws.chance(0.5)) await this.#letsGo();
    await this.#works();
  }

  async #letsGo(): Promise<void> {
    const [release] = this.#held.splice(this.draws.pick(this.#held.length), 1);
    if (release === undefined) return;
    this.#tell("a stalled instance goes on");
    release();
    await settled();
  }

  async #works(): Promise<void> {
    const run = await this.world.works();
    if (run === undefined) return;
    const what = this.world.byHand.has(run.executionId)
      ? "an operator"
      : new Date(run.slotAt).toISOString().slice(11, 16);
    this.#tell(`${run.executionId} starts for ${what}`);
    const beside = this.#running.find(({ tenantId }) => tenantId === run.tenantId);
    // beside a run started by hand the reservation is judged: one that came first may still reach the queue after it
    const isByHand = [run, beside].some((one) => this.world.byHand.has(one?.executionId ?? ""));
    if (beside !== undefined && !isByHand && !this.#hasMoved && !this.#mayOverlap())
      this.problems.push(`${run.executionId} runs beside ${beside.executionId}`);
    if (this.world.erasedTrees.has(run.executionId))
      this.problems.push(`${run.executionId} runs although its tree was erased`);
    if (run.tenantId === this.#erased) this.problems.push(`${run.executionId} runs after erasure`);
    this.#running.push(run);
  }

  #mayOverlap(): boolean {
    return this.#meta.overlapPolicy === ScheduleOverlapPolicy.AllowParallel;
  }

  /** A run ends; now and then the retention is right behind it. */
  async #endsAndIsSwept(): Promise<void> {
    await this.#runEnds();
    if (this.draws.chance(0.2)) await this.#sweeps();
  }

  async #runEnds(): Promise<void> {
    const [run] = this.#running.splice(this.draws.pick(this.#running.length), 1);
    if (run === undefined) return;
    this.#tell(`${run.executionId} ends`);
    await this.world.ends(run);
  }

  async #pausesOrResumes(): Promise<void> {
    const { schedules } = this.world.stores;
    if (this.#isPaused) await schedules.resume(KEY, { catchesUp: this.draws.chance(0.5) });
    else await schedules.pause(KEY);
    this.#isPaused = !this.#isPaused;
    this.#tell(this.#isPaused ? "paused" : "resumed");
  }

  async #sweeps(): Promise<void> {
    // the shortest retention, and a run that ended just now is as old as it: what an open reservation names must stay
    await this.world.clock.advance(ms(HOLD + 1));
    this.#tell("the retention sweeps");
    await this.world.sweeps(this.#one([HOLD, minutes(10)]));
  }

  async #retimes(): Promise<void> {
    const every = this.#one([EVERY, minutes(1), minutes(7), minutes(10)]);
    if (every === this.#meta.every) return;
    this.#slots.retimed(every, this.world.clock.now().getTime());
    const { passedSlotAt } = await this.world.row();
    const before = this.#droppedByBuilds;
    await this.#deploys({ every });
    // the slots of the cadence before wait for the next look: only those an earlier change left there already give way
    if (passedSlotAt === undefined && this.#droppedByBuilds > before)
      this.problems.push(
        `build ${String(this.#build)} dropped slots at the first change of their cadence`,
      );
  }

  async #changes(): Promise<void> {
    const drawn = this.draws.pick(13);
    if (drawn < 2) return this.#deploys({ every: this.#one([EVERY, minutes(1), minutes(10)]) });
    if (drawn < 4) return this.#deploys({ enabled: this.draws.chance(0.5) });
    if (drawn < 6) return this.#moves();
    if (drawn < 7) return this.#deploys("none");
    if (drawn < 9) this.#clockGoesBack();
    else if (drawn < 11) await this.#threadErased();
    else if (drawn < 12) await this.#tenantErased();
    else await this.#isDisabledForAMoment();
  }

  async #moves(): Promise<void> {
    this.#hasMoved = true;
    await this.#deploys({ tenant: { tenantId: this.#one(TENANTS) } });
  }

  #clockGoesBack(): void {
    const by = ms(seconds(10 + this.draws.pick(600)));
    this.world.clock.setBack(by);
    this.#tell(`the clock goes back ${String(by / 1000)} s`);
  }

  async #threadErased(): Promise<void> {
    if (await this.#reservedErased()) return;
    const over = this.world.started.filter((run) => !this.#running.includes(run));
    const run = over[this.draws.pick(over.length)];
    if (run === undefined) return;
    this.#tell(`the thread of ${run.executionId} is erased`);
    const threadId = `th-${run.executionId}`;
    await this.world.erases({ kind: ErasureKind.Thread, tenantId: run.tenantId, threadId });
  }

  /** The tree of a slot that is reserved and not settled yet: its root waits, was never queued, or is over. */
  async #reservedErased(): Promise<boolean> {
    const { reserved } = await this.world.row();
    if (reserved === undefined) return false;
    const { tenantId, executionId } = reserved;
    if (this.#running.some((run) => run.executionId === executionId)) return false;
    this.#tell(`the thread of ${executionId}, which is reserved, is erased`);
    const threadId = `th-${executionId}`;
    await this.world.erases({ kind: ErasureKind.Thread, tenantId, threadId });
    return true;
  }

  async #tenantErased(): Promise<void> {
    if (this.#erased !== undefined) return;
    const tenantId = this.#one(TENANTS);
    this.#tell(`tenant ${tenantId} is erased`);
    await this.world.erases({ kind: ErasureKind.Tenant, tenantId });
    this.#erased = tenantId;
    for (const run of this.#running.filter((one) => one.tenantId === tenantId))
      this.#running.splice(this.#running.indexOf(run), 1);
  }

  #instance(index: number): WorldInstance {
    const buildSequence = this.#build;
    const build = { buildId: `build-${String(buildSequence)}`, buildSequence };
    const meta = this.#isDropped ? undefined : this.#meta;
    return this.world.instance({ build, meta }, `i-${String(buildSequence)}-${String(index)}`);
  }

  #isDropped = false;

  /** A build takes over; one instance of the old may live on beside it. */
  async #deploys(change: Partial<ScheduleMeta> | "none"): Promise<void> {
    this.#isDropped = change === "none";
    if (change !== "none") this.#meta = { ...this.#meta, ...change };
    this.#build += 1;
    this.#tell(`build ${String(this.#build)}: ${JSON.stringify(change)}`);
    const old = this.draws.chance(0.5) ? this.#instances.slice(0, 1) : [];
    const next = [this.#instance(0), this.#instance(1)];
    this.#hearsDropped((await next[0]?.declares())?.dropped ?? []);
    this.#instances = [...next, ...old];
  }

  #hearsDropped(dropped: readonly DroppedSlot[]): void {
    for (const { slotAt, rest } of dropped) {
      const count = 1 + definedOf(countOfRest(slotAt, rest), "every build here reads the cadence");
      this.#droppedByBuilds += count;
      this.#tell(`the build says that ${String(count)} slots were dropped`);
    }
  }

  /** The faults end, every run too, and two quiet slots pass. */
  async #rests(): Promise<void> {
    this.#tell("calm");
    for (const release of this.#held.splice(0)) {
      if (this.draws.chance(0.5)) release();
      await settled();
    }
    if (this.#isPaused) await this.#pausesOrResumes();
    if (this.#isDropped) await this.#deploys({});
    this.#instances = [this.#instance(0)];
    for (let turn = 0; turn < 40; turn += 1) await this.#quietMinute();
  }

  async #quietMinute(): Promise<void> {
    while (this.#running.length > 0) await this.#runEnds();
    await this.#instances[0]?.looks();
    while ((await this.world.stores.queue.countByStatus()).queued > 0) await this.#works();
    await this.world.clock.advance(minutes(1));
  }

  async #judged(): Promise<void> {
    const row = await this.world.row();
    const slots = this.world.started.map(({ slotAt }) => slotAt);
    this.#startedRightly(slots);
    if (!this.#hasMoved) this.problems.push(...this.world.besides);
    if (row.reserved !== undefined) this.problems.push("a reservation is still open");
    if (row.bufferedSlotAt !== undefined) this.problems.push("a slot is still buffered");
    if (this.kind !== "changing") this.#counted(slots.length, this.#slots.dueUntil(row));
    const tenantId = (this.#meta.tenant as { tenantId?: string } | undefined)?.tenantId;
    const isAlive = this.#meta.enabled !== false && (tenantId ?? "default") !== this.#erased;
    if (isAlive) this.#isAlive(slots);
  }

  /** No slot started twice, and no execution that was given up; none cancelled that was written down. */
  #startedRightly(slots: readonly number[]): void {
    for (const slot of new Set(slots.filter((one, index) => slots.indexOf(one) !== index)))
      this.problems.push(`the slot ${new Date(slot).toISOString()} was started twice`);
    for (const id of this.world.wronglyCancelled)
      this.problems.push(`${id} was cancelled after it had been written down as started`);
    for (const { executionId } of this.world.started)
      if (this.world.givenUp.has(executionId))
        this.problems.push(`${executionId} was started although it had been given up`);
  }

  /** Every slot up to the last looked at started an execution or was told, by a look or by a declaration, once. */
  #counted(started: number, due: number): void {
    const skipped = Object.values(this.world.skipped()).reduce((sum, count) => sum + count, 0);
    if (started + skipped + this.#droppedByBuilds !== due)
      this.problems.push(
        `${String(due)} slots, ${String(started)} started, ${JSON.stringify(this.world.skipped())} told, ${String(this.#droppedByBuilds)} dropped by builds`,
      );
  }

  /** The two last whole slots of the calm were started. */
  #isAlive(slots: readonly number[]): void {
    const every = this.#meta.every ?? EVERY;
    const now = this.world.clock.now().getTime() - minutes(1);
    const last = Math.floor(now / every) * every;
    for (const slot of [last, last - every])
      if (!slots.includes(slot))
        this.problems.push(`${new Date(slot).toISOString()} of the calm did not start`);
  }
}
