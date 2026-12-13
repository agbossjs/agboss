import { sortedJson } from "../../flow/runtime/json.js";
import type { ShadowBoundary } from "./shadow-kinds.js";
import type { ShadowTripwire } from "./shadow-tripwire.js";

/**
 * The frozen boundaries of one replay (#1477): every call the kept execution's tree made that left the
 * process, answered again in the order it was made — FIFO by `(boundary, name, canonical input)`. A call
 * the kept execution never made with those arguments is a miss: recorded on the tripwire, thrown, never
 * forwarded. A call whose arguments were not kept (an action's) is matched by its name alone.
 */

/** How a kept call ended: what it gave, that it declined (a tool's refusal, its reason as kept), or that it failed. */
export type ShadowAnswer =
  | { readonly kind: "returns"; readonly value: unknown }
  | { readonly kind: "refuses"; readonly reason: string }
  | { readonly kind: "fails"; readonly code: string };

/** One kept call. `input` absent: its arguments were not kept, any call of the name takes it. */
export interface ShadowCall {
  readonly boundary: ShadowBoundary;
  readonly name: string;
  readonly input?: unknown;
  readonly hasInput: boolean;
  readonly answer: ShadowAnswer;
}

/** A call's key: its boundary and name, and its canonical input when it was kept (a call without one matches any). */
const keyOf = (boundary: ShadowBoundary, name: string, input?: string): string =>
  input === undefined ? `${boundary}\u0000${name}` : `${boundary}\u0000${name}\u0000${input}`;

export class ShadowCassette {
  readonly #queues = new Map<string, ShadowAnswer[]>();
  #served = 0;

  constructor(
    calls: readonly ShadowCall[],
    private readonly tripwire: ShadowTripwire,
  ) {
    for (const call of calls) {
      const key = keyOf(
        call.boundary,
        call.name,
        call.hasInput ? sortedJson(call.input) : undefined,
      );
      const queue = this.#queues.get(key) ?? [];
      queue.push(call.answer);
      this.#queues.set(key, queue);
    }
  }

  /** How many calls were answered from the cassette. */
  get served(): number {
    return this.#served;
  }

  /** The kept answer of this call; a miss throws (after the tripwire heard it). */
  take(boundary: ShadowBoundary, name: string, input: unknown): ShadowAnswer {
    const answer =
      this.#queues.get(keyOf(boundary, name, sortedJson(input)))?.shift() ??
      this.#queues.get(keyOf(boundary, name))?.shift();
    if (answer === undefined) throw this.tripwire.trip({ boundary, name });
    this.#served += 1;
    return answer;
  }

  /** A call that must never leave the process during a replay (an index write, a channel's notice): always a leak. */
  refuse(boundary: ShadowBoundary, name: string): never {
    throw this.tripwire.trip({ boundary, name });
  }
}
