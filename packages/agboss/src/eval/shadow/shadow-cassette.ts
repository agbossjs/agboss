import { redactedFilesIn } from "../../a2a/files/a2a-file-scrub.js";
import { sortedJson } from "../../flow/runtime/json.js";
import type { FieldMask } from "../../dto/redact.js";
import { tokenFieldMask } from "../../pii/field-masks.js";
import { mappedStrings } from "../../pii/strings.js";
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
  /** What else decides its answer: a search's `topK`, scope and filter, the conversation of an A2A call. */
  readonly options?: unknown;
  readonly hasInput: boolean;
  readonly answer: ShadowAnswer;
}

/** A call's key: its boundary and name (a call whose input was not kept is queued by these alone). */
const keyOf = (boundary: ShadowBoundary, name: string): string => `${boundary}\u0000${name}`;

/** The queue of one key in a map of queues, made on first use. */
function queueOf(queues: Map<string, ShadowAnswer[]>, key: string): ShadowAnswer[] {
  const queue = queues.get(key) ?? [];
  queues.set(key, queue);
  return queue;
}

/**
 * How a boundary's input is read in the masked domain (#1683): its component's own DTO fields, `sensitive` ones through
 * the field mask. None for a boundary with no DTO (a knowledge base's query, an MCP tool's arguments).
 */
export type ShadowInputShape = (input: unknown, mask: FieldMask) => unknown;

/** What a call asked: its input and what else decides its answer. */
type ShadowAsked = Pick<ShadowCall, "input" | "options">;

/** How a call is looked up besides its name and input. */
export interface ShadowReading extends Pick<ShadowCall, "options"> {
  readonly shape?: ShadowInputShape | undefined;
}

/**
 * The domain both sides of a lookup are compared in (#1683, #1586 Q2): the kept call's input was surrogated on its own
 * (`syn-author-2`), the candidate's live one on the record's (`syn-author-1`), so the two are compared as the history
 * stores them — `sensitive` fields through one deterministic field key (`mask()` collapses both to its placeholder,
 * `mask(part)` leaves the visible part, `tokenize()` gives one token per value, so a wrong entity still differs), then
 * the observability mask's text, no file's bytes. Only the lookup key is projected; the answer is returned as kept.
 */
export class ShadowProjection {
  /** The observability masks' text path (no model), applied to every string; set once the replay's workflows exist. */
  text?: (text: string) => string;

  /** `fieldKey`: the key every field token of this replay is made under. */
  constructor(readonly fieldKey: string) {}
}

/** What answers a boundary's calls: a replay's cassette, or an eval attempt's (#884). A call nothing answers throws, after the tripwire heard it. */
export interface ShadowAnswers {
  readonly take: (
    boundary: ShadowBoundary,
    name: string,
    input: unknown,
    reading?: ShadowReading,
  ) => ShadowAnswer;
}

export class ShadowCassette implements ShadowAnswers {
  /** Calls kept with their input, by name key. */
  readonly #kept = new Map<string, ShadowCall[]>();
  /** Calls kept with their input, by name key and projected input, indexed at the name's first take. */
  readonly #exact = new Map<string, Map<string, ShadowAnswer[]>>();
  /** Calls kept without one (an action's), by key: any input takes them. */
  readonly #any = new Map<string, ShadowAnswer[]>();
  #served = 0;

  constructor(
    calls: readonly ShadowCall[],
    private readonly tripwire: ShadowTripwire,
    private readonly projection?: ShadowProjection,
  ) {
    for (const call of calls) {
      const key = keyOf(call.boundary, call.name);
      if (call.hasInput) {
        const same = this.#kept.get(key);
        if (same === undefined) this.#kept.set(key, [call]);
        else same.push(call);
      } else queueOf(this.#any, key).push(call.answer);
    }
  }

  /** An input as the lookup reads it: projected when the replay has a projection, else as it is. */
  #keyOfInput({ input, options }: ShadowAsked, shape: ShadowInputShape | undefined): string {
    return options === undefined
      ? this.#keyOf(input, shape)
      : `${this.#keyOf(input, shape)}\u0000${this.#keyOf(options)}`;
  }

  #keyOf(input: unknown, shape?: ShadowInputShape): string {
    const { projection } = this;
    if (projection === undefined) return sortedJson(input);
    const fields =
      shape === undefined ? input : shape(input, tokenFieldMask(projection.fieldKey, {}).mask);
    const shown = redactedFilesIn(fields);
    return sortedJson(
      projection.text === undefined ? shown : mappedStrings(shown, projection.text),
    );
  }

  /** The kept calls of a name by their projected input: made at the name's first take, its queues shifted from then on. */
  #indexOf(key: string, shape: ShadowInputShape | undefined): Map<string, ShadowAnswer[]> {
    const known = this.#exact.get(key);
    if (known !== undefined) return known;
    const index = new Map<string, ShadowAnswer[]>();
    const calls = this.#kept.get(key);
    if (calls !== undefined)
      for (const call of calls) queueOf(index, this.#keyOfInput(call, shape)).push(call.answer);
    this.#exact.set(key, index);
    return index;
  }

  /** How many calls were answered from the cassette. */
  get served(): number {
    return this.#served;
  }

  /** The kept answer of this call, taken; `undefined` when none is left. */
  find(
    boundary: ShadowBoundary,
    name: string,
    input: unknown,
    { shape, options }: ShadowReading = {},
  ): ShadowAnswer | undefined {
    const key = keyOf(boundary, name);
    const answer =
      this.#indexOf(key, shape).get(this.#keyOfInput({ input, options }, shape))?.shift() ??
      this.#any.get(key)?.shift();
    if (answer !== undefined) this.#served += 1;
    return answer;
  }

  /** The kept answer of this call; a miss throws (after the tripwire heard it). */
  take(
    boundary: ShadowBoundary,
    name: string,
    input: unknown,
    reading?: ShadowReading,
  ): ShadowAnswer {
    const answer = this.find(boundary, name, input, reading);
    if (answer === undefined) throw this.tripwire.trip({ boundary, name });
    return answer;
  }
}
