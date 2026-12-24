import type {
  ScheduleBuild,
  ScheduleDeclareOutcome,
  ScheduleKey,
} from "../../../src/infrastructure/schedule.repository.js";
import { pauseCalendarOf } from "../../../src/calendar/calendar-source.js";
import { definedOf, loadsInFlight } from "../../../src/infrastructure/clock.js";
import { declaredScheduleOf } from "../../../src/schedules/declared-schedule.js";
import type { ScheduleFiringParts } from "../../../src/schedules/schedule-evaluation.js";
import { ScheduleFiring } from "../../../src/schedules/schedule-firing.js";
import { evaluationTimeOf } from "../../../src/schedules/schedule-timeout.js";
import {
  scheduleOf,
  type ScheduleMeta,
  type ScheduleTick,
} from "../../../src/schedules/schedule.decorator.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { turns } from "../../app/support/root-queue-search-stores.js";
import { scheduleWith } from "../fixtures/firing.application.js";
import type { WorldStores } from "./firing-world-stores.js";

/**
 * One instance of the firing world (#1615), with the definition of its build. A test holds a call of it — before the store sees
 * it, or before the instance hears the answer — for ever (it died) or until later (it stalled).
 */

export const APPLICATION = "firing-world";
export const KEY: ScheduleKey = { application: APPLICATION, schedule: "five-schedule" };

/** How long a claim holds: no sweep removes a row that ended less long ago (`retention-sources.ts`). */
export const HOLD = seconds(30);

/** The calls of a fire a test may hold. */
export type HeldCall =
  | "reserveFire"
  | "commitEvaluation"
  | "holdReservation"
  | "giveUpReservation"
  | "enqueue"
  | "mark"
  | "withdraw";

export type Moment = `${"before" | "after"} ${HeldCall}`;

export type Gate = <T>(op: HeldCall, call: () => Promise<T>) => Promise<T>;

/** What a deployment declares: nothing for one that lists no schedule. */
export interface Version {
  readonly build: ScheduleBuild;
  readonly meta?: Partial<ScheduleMeta> | undefined;
  readonly buildInput?: ((tick: ScheduleTick) => unknown) | undefined;
}

export const V1: ScheduleBuild = { buildId: "build-1", buildSequence: 1 };
export const V2: ScheduleBuild = { buildId: "build-2", buildSequence: 2 };

/** What an instance needs of the world it runs in. */
export interface InstanceWorld {
  readonly clock: VirtualClock;
  readonly stores: WorldStores;
  partsFor(schedules: ScheduleFiringParts["schedules"], gate: Gate): ScheduleFiringParts;
}

/** The evaluations under way in the tests of this file, and those of them that wait for a hold. */
const work = { running: 0, held: 0 };

/** The turns after which an evaluation that neither ended nor waits for a hold is one that hangs in the schedule's own code. */
const HANGS_AFTER = 300;

/** What is under way ends, or waits for a hold. A module the core loads on its first use takes the turns the disk needs: not counted. */
export async function settled(): Promise<void> {
  await turns(2);
  for (let turn = 0; work.running > work.held && turn < HANGS_AFTER; turn += 1) {
    await Promise.all(loadsInFlight());
    await turns(1);
  }
}

const heldBy = async (hold: Promise<void> | undefined): Promise<void> => {
  if (hold === undefined) return;
  work.held += 1;
  await hold;
  work.held -= 1;
};

const metaOf = (more: Partial<ScheduleMeta>): ScheduleMeta => ({
  ...definedOf(scheduleOf(scheduleWith()), "the class has its @Schedule"),
  ...more,
});

/** One instance: it looks when it is told to. */
export class WorldInstance {
  readonly #holds = new Map<Moment, Promise<void>>();
  readonly #firing: ScheduleFiring;
  readonly #schedules: ScheduleFiringParts["schedules"];

  constructor(
    private readonly world: InstanceWorld,
    private readonly version: Version,
    private readonly name: string,
  ) {
    const { meta, buildInput } = version;
    const full = meta && metaOf(meta);
    const declared =
      full &&
      declaredScheduleOf({
        ...{ meta: full, workflow: "slot-workflow", start: "slot-workflow-start" },
        ...{ startInput: undefined, buildInput },
        calendar: pauseCalendarOf(full.calendar, () => undefined),
      });
    this.#schedules = new Map(declared && [[declared.meta.name, declared]]);
    this.#firing = new ScheduleFiring(world.partsFor(this.#schedules, this.#gate));
  }

  readonly #gate: Gate = async (op, call) => {
    await heldBy(this.#holds.get(`before ${op}`));
    const answer = await call();
    await heldBy(this.#holds.get(`after ${op}`));
    return answer;
  };

  /** Holds every such call from now on; the answer lets them go. */
  holds(moment: Moment): () => void {
    let release = (): void => undefined;
    this.#holds.set(moment, new Promise<void>((resolve) => (release = resolve)));
    return () => {
      this.#holds.delete(moment);
      release();
    };
  }

  /** Declares what its build declares; `rolledBack`: builds with no live worker. */
  async declares(rolledBack: readonly ScheduleBuild[] = []): Promise<ScheduleDeclareOutcome> {
    const { clock, stores } = this.world;
    const definitions = await Promise.all(
      [...this.#schedules.values()].map(async (one) => {
        const time = evaluationTimeOf(clock, minutes(1), new AbortController().signal);
        const { definition } = await one.definitionAt(clock.now(), time);
        time.release();
        return definition;
      }),
    );
    return stores.schedules.declare(APPLICATION, definitions, this.version.build, { rolledBack });
  }

  /** One look: what is due is claimed and carried out, as far as nothing holds it. */
  async looks(): Promise<boolean> {
    const claimed = await this.world.stores.schedules.claimDue(APPLICATION, {
      ...{ instanceId: this.name, build: this.version.build, limit: 1 },
      holdFor: () => HOLD,
    });
    for (const one of claimed) {
      work.running += 1;
      void this.#firing.evaluate(one).finally(() => (work.running -= 1));
    }
    await settled();
    return claimed.length > 0;
  }
}
