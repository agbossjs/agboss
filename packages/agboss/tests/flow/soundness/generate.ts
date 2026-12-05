import fc from "fast-check";
import {
  POOL_SLOTS,
  type ActionSpec,
  type End,
  type Path,
  type Program,
  type Read,
  type Slot,
  type Step,
} from "./program.js";

/**
 * #1456: the program generator. A program is decoded from a tape of small integers, so fast-check's
 * seeded runs are deterministic, shrinking a tape simplifies the program (a zero reads as "the plainest
 * choice"), and a failing program is replayable from its seed. The grammar is drawn with a bias to valid
 * programs — reads mostly name slots the path wrote — and a share of deliberately invalid ones (a read of a
 * slot nothing wrote, two branches writing one slot), which `check` must reject with a fault that is real.
 */

const TAPE = 96;

class Tape {
  private at = 0;
  constructor(private readonly values: readonly number[]) {}

  /** The next number in `0…bound-1`; an exhausted tape reads as zeros. */
  next(bound: number): number {
    const value = this.values[this.at] ?? 0;
    this.at += 1;
    return value % bound;
  }

  /** `true` about `percent` times in a hundred. */
  chance(percent: number): boolean {
    return this.next(100) < percent;
  }

  pick<T>(from: readonly T[]): T {
    return from[this.next(from.length)] as T;
  }
}

interface Budget {
  actions: number;
  routers: number;
  finishes: number;
}

const MAX_ACTIONS = 6;

/** What the path holds while it is drawn: what it wrote, what no node read yet, what may be empty. */
interface Held {
  readonly written: readonly Slot[];
  readonly unread: readonly Slot[];
  readonly maybe: readonly Slot[];
}

function readsOf(tape: Tape, held: Held): readonly Read[] {
  const reads: Read[] = [];
  const add = (slot: Slot): void => {
    if (reads.some((one) => one.slot === slot)) return;
    const optional = held.maybe.includes(slot) ? tape.chance(90) : tape.chance(25);
    reads.push({ slot, optional });
  };
  // most values are read by the next node, as a program that passes `[flow.unused-output]` needs
  for (const slot of held.unread) if (tape.chance(92)) add(slot);
  const count = tape.next(3);
  for (let index = 0; index < count; index += 1) {
    const known: readonly Slot[] = ["m", ...held.written];
    add(tape.chance(5) ? tape.pick(POOL_SLOTS) : tape.pick(known));
  }
  return reads;
}

function writesOf(tape: Tape, held: Held, taken: readonly Slot[]): Slot {
  const again = held.written.filter((slot) => !taken.includes(slot));
  if (again.length > 0 && tape.chance(30)) return tape.pick(again);
  const free = POOL_SLOTS.filter((slot) => !taken.includes(slot));
  return tape.chance(95) && free.length > 0 ? tape.pick(free) : tape.pick(POOL_SLOTS);
}

function decode(tape: Tape, name: string): Program {
  const budget: Budget = { actions: 0, routers: 0, finishes: 0 };
  const action = (held: Held, taken: readonly Slot[] = []): ActionSpec => {
    budget.actions += 1;
    return {
      id: `a${String(budget.actions)}`,
      reads: readsOf(tape, held),
      writes: writesOf(tape, held, taken),
    };
  };
  const finish = (held: Held): End => {
    budget.finishes += 1;
    const pool = held.unread.length > 0 && tape.chance(92) ? held.unread : held.written;
    const reads = pool.length > 0 && tape.chance(95) ? tape.pick(pool) : tape.pick(POOL_SLOTS);
    return { t: "finish", finish: { id: `f${String(budget.finishes)}`, reads } };
  };

  interface Drawn {
    readonly step: Step;
    readonly held: Held;
  }

  /** `.inParallel([…]).join()`, with the join's side path when it has one. */
  const launch = (held: Held, hasSide: boolean, depth: number): Drawn => {
    const size = 2 + tape.next(2);
    const taken: Slot[] = [];
    // a branch never rewrites what a sibling may have read, or the join hands over an outdated answer
    const branches = Array.from(
      { length: Math.min(size, MAX_ACTIONS - budget.actions) },
      (_, at) => {
        const spec = action(held, [...taken, ...held.written]);
        taken.push(spec.writes);
        // a join's side path is reached by a branch that can fail the launch: one is never skipped
        return { action: spec, skip: !(hasSide && at === 0) && tape.chance(40) };
      },
    );
    // a failed step's side path runs from the scope before it: what that step read is read
    const onError = hasSide ? path({ ...held, unread: [] }, depth + 1, true) : undefined;
    return {
      step: { t: "par", branches, ...(onError === undefined ? {} : { onError }) },
      held: {
        written: [...held.written, ...taken],
        unread: taken,
        maybe: [...held.maybe, ...branches.filter((b) => b.skip).map((b) => b.action.writes)],
      },
    };
  };

  /** `.toAction(A)`, with the side path of its failure when it has one. */
  const single = (held: Held, hasSide: boolean, depth: number): Drawn => {
    const spec = action(held);
    const onError = hasSide ? path({ ...held, unread: [] }, depth + 1, true) : undefined;
    return {
      step: { t: "act", action: spec, ...(onError === undefined ? {} : { onError }) },
      held: {
        written: [...held.written, spec.writes],
        unread: [spec.writes],
        maybe: held.maybe.filter((slot) => slot !== spec.writes),
      },
    };
  };

  /** The next step of a path: a launch (not first on a side path, not after a launch) or one action. */
  const next = (held: Held, depth: number, isFirstOfSide: boolean, previous?: Step): Drawn => {
    const isLaunch =
      !isFirstOfSide &&
      previous?.t !== "par" &&
      budget.actions < MAX_ACTIONS - 1 &&
      tape.chance(25);
    const hasSide = depth < 2 && budget.actions < MAX_ACTIONS - 1 && tape.chance(30);
    return isLaunch ? launch(held, hasSide, depth) : single(held, hasSide, depth);
  };

  /** `starts`: a route or a side path begins at an action or a finish, never at a launch. */
  const path = (from: Held, depth: number, starts: boolean): Path => {
    const steps: Step[] = [];
    let held = from;
    const count = budget.actions >= MAX_ACTIONS ? 0 : tape.next(depth === 0 ? 4 : 3);
    for (let index = 0; index < count && budget.actions < MAX_ACTIONS; index += 1) {
      const drawn = next(held, depth, starts && index === 0, steps[steps.length - 1]);
      steps.push(drawn.step);
      held = drawn.held;
    }
    if (!(depth < 2 && budget.actions < MAX_ACTIONS - 1 && tape.chance(25)))
      return { steps, end: finish(held) };
    budget.routers += 1;
    const id = `r${String(budget.routers)}`;
    const routes = Array.from({ length: 2 + tape.next(2) }, () => path(held, depth + 1, true));
    return { steps, end: { t: "route", router: { id }, routes } };
  };

  return { name, path: path({ written: [], unread: ["m"], maybe: [] }, 0, false) };
}

/** A program of the tape; `name` makes its components unique. */
export const programOf = (tape: readonly number[], name: string): Program =>
  decode(new Tape(tape), name);

/** The arbitrary the property runs draw from: a tape of entropy. */
export const tapeArbitrary: fc.Arbitrary<number[]> = fc.array(fc.integer({ min: 0, max: 255 }), {
  minLength: TAPE,
  maxLength: TAPE,
});
