import { vi } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { StoreOutcomeSource } from "../../../src/infrastructure/store-call-timeout.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, ms, seconds } from "../../../src/units/index.js";
import { turns, type Draws } from "../../app/support/root-queue-search-stores.js";

/**
 * The stores of one trial of the random search of the schedules' firing (#1615): a call on the way of a fire is delayed, is
 * refused (the process died before it), loses its answer (it died after it), lands after its caller gave it up, or stalls
 * for longer than a claim and then goes on as if nothing had happened. All drawn from the seed.
 */

type AnyCall = (...args: unknown[]) => Promise<unknown>;

enum Fault {
  Dies = "dies before",
  Loses = "loses the answer of",
  Late = "gives up, and later lands",
  Stalls = "stalls in",
}

export const FAULTS = Object.values(Fault);

/** What a call was asked and answered, for the invariants and the story. */
export interface SeenCall {
  readonly op: string;
  readonly args: readonly unknown[];
  readonly answer: unknown;
  readonly at: Date;
}

/** A text of what matters of a call, for the story of a broken invariant. */
const textOf = (value: unknown): string =>
  JSON.stringify(value, (key, one: unknown) =>
    ["payload", "contexts", "input"].includes(key) ? undefined : one,
  ).slice(0, 260);

/** What the trials of a run of the search came to, counted: a search that reaches no give-up proves nothing of one. */
export const reached = new Map<string, number>();

const reaches = (what: string): void => {
  reached.set(what, (reached.get(what) ?? 0) + 1);
};

/** The turns of a call's answer the search is about. */
function outcomeOf(op: string, args: readonly unknown[], answer: unknown): string {
  if (op !== "commitEvaluation") return (answer as { kind?: string } | undefined)?.kind ?? "";
  const { givenUp } = args[1] as { readonly givenUp?: unknown };
  return `${String(answer)}${givenUp === undefined ? "" : ", given up"}`;
}

export class FaultyStores {
  readonly story: string[] = [];
  readonly seen: SeenCall[] = [];
  readonly #late: Promise<unknown>[] = [];
  readonly #wrapped = new WeakSet<object>();
  readonly #failRate: number;
  readonly #healed = new Set<string>();
  #isCalm = false;

  constructor(
    private readonly draws: Draws,
    private readonly clock: VirtualClock,
  ) {
    this.#failRate = [0, 0.05, 0.15, 0.3][draws.pick(4)] ?? 0;
  }

  /** Whether any call of the trial may have failed: an answer that was lost may have been told twice. */
  get hasFaults(): boolean {
    return this.#failRate > 0;
  }

  tell(what: string): void {
    this.story.push(`${this.clock.now().toISOString().slice(11, 19)} ${what}`);
  }

  /** From here on every call works; resolves once the late ones have landed. */
  async calmed(): Promise<void> {
    this.#isCalm = true;
    await Promise.all(this.#late);
  }

  /** From here on the calls of `op` work, the others go on failing. */
  heals(op: string): void {
    this.#healed.add(op);
  }

  /** Wraps the calls `ops` of a store or prototype, once however many instances share it. */
  wrap(store: object, ops: readonly string[]): void {
    if (this.#wrapped.has(store)) return;
    this.#wrapped.add(store);
    for (const op of ops) {
      const real = Reflect.get(store, op) as AnyCall;
      const run = (target: object, args: unknown[]) =>
        this.#called(op, args, async () => {
          const answer = await real.apply(target, args);
          reaches(`${op}: ${outcomeOf(op, args, answer)}`);
          this.seen.push({ op, args, answer, at: this.clock.now() });
          const isQuiet = Array.isArray(answer) && answer.length === 0;
          if (!isQuiet) this.tell(`${op} ${textOf(args)} -> ${textOf(answer)}`);
          return answer;
        });
      vi.spyOn(store as Record<string, AnyCall>, op).mockImplementation(function (
        this: object,
        ...args: unknown[]
      ) {
        return run(this, args);
      });
    }
  }

  async #called(
    op: string,
    args: readonly unknown[],
    real: () => Promise<unknown>,
  ): Promise<unknown> {
    const { draws, clock } = this;
    await turns(draws.pick(4));
    const isSafe = this.#isCalm || op === "declare" || this.#healed.has(op);
    if (isSafe || !draws.chance(this.#failRate)) return real();
    const fault = FAULTS[draws.pick(FAULTS.length)] ?? Fault.Dies;
    const wait = seconds(1 + draws.pick(draws.chance(0.3) ? 1_500 : 60));
    reaches(`${fault} ${op}`);
    this.tell(`somebody ${fault} ${op} ${textOf(args[0])} (${String(wait / 1000)} s)`);
    if (fault === Fault.Dies) throw new Error("the process died");
    if (fault === Fault.Stalls) {
      await clock.sleep(wait);
      return real();
    }
    if (fault === Fault.Loses) await real();
    else this.#late.push(clock.sleep(wait).then(() => real().catch(() => undefined)));
    throw new StoreError.OutcomeUnknown({
      ...{ store: "SearchStore", operation: op, source: StoreOutcomeSource.Transport },
      cause: new Error("connection reset"),
    });
  }
}

/** The longest a call of a trial stalls. */
export const LONGEST_STALL = ms(minutes(25) + seconds(1));
