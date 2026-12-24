import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { StoreOutcomeSource } from "../../../src/infrastructure/store-call-timeout.js";

/**
 * The stores of one trial of the random interleaving search of `app.enqueue` (#1609): every call of the enqueue path is delayed by a
 * random number of event-loop turns and may be refused, lose its answer or land late; a worker's may stall. All drawn from the seed.
 */

/** The draws of a trial: the whole of it follows from its seed, so their order is part of what a seed means. */
export interface Draws {
  readonly chance: (share: number) => boolean;
  readonly pick: (count: number) => number;
}

/** Mulberry32. */
export function drawsOf(seed: number): Draws {
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (share) => random() < share,
    pick: (count) => Math.floor(random() * count),
  };
}

export const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

type AnyCall = (...args: unknown[]) => Promise<unknown>;

const lost = (operation: string) =>
  new StoreError.OutcomeUnknown({
    store: "SearchStore",
    operation,
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The root a store call is about. */
function rootOf([first, second]: readonly unknown[]): string {
  if (typeof first === "object" && first !== null)
    for (const key of ["runId", "executionId", "rootExecutionId"]) {
      const id: unknown = Reflect.get(first, key);
      if (typeof id === "string") return id;
    }
  return String(second ?? first);
}

/** What a store answered, for the log: an outcome's kind, a text, a `false`. */
function saidOf(answer: unknown): string {
  const said: unknown =
    typeof answer === "object" && answer !== null ? Reflect.get(answer, "kind") : answer;
  return typeof said === "string" || said === false ? String(said) : "";
}

/** The writes of a caller that may fail. */
const FAULTY = ["enqueue", "createThread", "appendIfRunAbsent", "requestCancel"];

/** What happened to a root, first: positions in the log. */
export type Moment = "looked" | "landed" | "claimed" | "marked";

/** One store call: who makes it (a caller, or the instance that owns the store), what it is and which root it is about. */
interface Call {
  readonly who: string;
  readonly isCaller: boolean;
  readonly op: string;
  readonly id: string;
}

/** The wrapped stores of a trial and what they saw. */
export class SearchStores {
  /** The interleaving, to read when an invariant is broken. */
  readonly log: string[] = [];
  readonly roots = new Set<string>();
  /** Roots whose cancel mark could not be written: what runs of them is documented. */
  readonly unmarked = new Set<string>();
  /** The instances of one in-memory application share a store object: who calls is known by the async context. */
  readonly caller = new AsyncLocalStorage<string>();
  readonly #late: Promise<unknown>[] = [];
  readonly #times = new Map<string, number>();
  readonly #wrapped = new Map<object, Set<string>>();
  readonly #failRate: number;
  readonly #canMarkFail: boolean;
  #stalls: number;

  constructor(private readonly draws: Draws) {
    this.#failRate = draws.chance(0.75) ? 0.18 : 0;
    this.#stalls = draws.chance(0.4) ? 1 + draws.pick(2) : 0;
    this.#canMarkFail = draws.chance(0.15);
  }

  /** Every write that was to land late has landed. */
  async landed(): Promise<void> {
    await Promise.all(this.#late);
  }

  note(what: Moment, id: string): void {
    const key = `${what} ${id}`;
    if (!this.#times.has(key)) this.#times.set(key, this.log.length);
  }

  /** When it first happened to the root: `Infinity`, never. */
  at(what: Moment, id: string): number {
    return this.#times.get(`${what} ${id}`) ?? Number.POSITIVE_INFINITY;
  }

  /** Wraps the calls `ops` of `store`, once however many instances share it. */
  wrap(owner: string, store: object, ops: readonly string[]): void {
    const done = this.#wrapped.get(store) ?? new Set<string>();
    this.#wrapped.set(store, done);
    for (const op of ops) {
      if (done.has(op)) continue;
      done.add(op);
      const real = (Reflect.get(store, op) as AnyCall).bind(store);
      vi.spyOn(store as Record<string, AnyCall>, op).mockImplementation((...args) => {
        const actor = this.caller.getStore();
        const isCaller = actor !== undefined;
        return this.#called({ who: actor ?? owner, isCaller, op, id: rootOf(args) }, () =>
          real(...args),
        );
      });
    }
  }

  async #called(call: Call, real: () => Promise<unknown>): Promise<unknown> {
    const { op, id } = call;
    if (op === "enqueue") this.roots.add(id);
    await this.#delayed(call);
    if (this.#mayFail(call) && this.draws.chance(this.#failRate)) return this.#faulted(call, real);
    const answer = await real();
    this.#answered(call, answer);
    await turns(this.draws.pick(4));
    return answer;
  }

  #mayFail({ isCaller, op }: Call): boolean {
    return isCaller && FAULTY.includes(op) && (op !== "requestCancel" || this.#canMarkFail);
  }

  async #delayed({ who, isCaller, op, id }: Call): Promise<void> {
    const { chance, pick } = this.draws;
    if (!isCaller && op !== "findByTenantIdAndRunId" && this.#stalls > 0 && chance(0.3)) {
      this.#stalls -= 1;
      this.log.push(`${who}.${op}(${id}) stalls`);
      await turns(150 + pick(300));
    } else await turns(pick(6));
  }

  /** One fault of a caller's write: refused, done with its answer lost, or landing after its caller gave it up. */
  async #faulted({ who, op, id }: Call, real: () => Promise<unknown>): Promise<never> {
    const { pick } = this.draws;
    const kind = pick(3);
    const what = ["refused", "loses its answer", "lands late"][kind];
    this.log.push(`${who}.${op}(${id}) ${String(what)}`);
    if (op === "requestCancel") this.unmarked.add(id);
    if (kind === 0) throw new Error("refused");
    if (kind === 1) {
      await real().catch(() => undefined);
      await turns(pick(60));
      throw lost(op);
    }
    const landing = turns(10 + pick(60)).then(async () => {
      if (op === "enqueue") this.note("landed", id);
      this.log.push(`${who}.${op}(${id}) lands`);
      await real().catch(() => undefined);
    });
    this.#late.push(landing);
    throw lost(op);
  }

  #answered({ who, op, id }: Call, answer: unknown): void {
    if (op !== "claimNextQueued") {
      this.log.push(`${who}.${op}(${id}) ${saidOf(answer)}`);
      if (op === "requestCancel") this.note("marked", id);
      return;
    }
    if (typeof answer !== "object" || answer === null) return;
    const claimed = String(Reflect.get(answer, "executionId"));
    this.note("claimed", claimed);
    this.log.push(`${who} claims ${claimed}`);
  }
}
