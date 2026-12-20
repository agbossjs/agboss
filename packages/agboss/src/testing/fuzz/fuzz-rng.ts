/**
 * The seeded generator of the fuzzers (#1623): a splitmix32-seeded sfc32, so the same `seed` gives
 * the same numbers on every OS and Node version — no `Math.random()`, no wall clock. A fuzzer
 * forks one generator per path or field (`fork(label)`), so adding a case never shifts the values
 * another case gets.
 */

/** The name of the variable `agboss test --seed <n>` sets and the fuzzers read (#1623). */
export const FUZZ_SEED_ENV_VARIABLE = "AGBOSS_FUZZ_SEED";

/** The seed a fuzzer uses when it is given none and the environment has none. */
export const DEFAULT_FUZZ_SEED = 0xa6b055;

const TWO_POW_32 = 2 ** 32;

/** Whether `seed` is a seed: a safe integer from 0. */
const isSeed = (seed: unknown): seed is number =>
  typeof seed === "number" && Number.isSafeInteger(seed) && seed >= 0;

/**
 * The seed of a run: the one given, else `AGBOSS_FUZZ_SEED` when it holds a whole number from 0,
 * else `DEFAULT_FUZZ_SEED`. A given seed that is none is a `RangeError`: a typo never falls back to
 * another seed silently.
 */
export function fuzzSeedOf(
  seed?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  if (seed !== undefined) {
    if (!isSeed(seed))
      throw new RangeError(`seed: ${String(seed)} — a whole number from 0 (a safe integer)`);
    return seed;
  }
  const text = env[FUZZ_SEED_ENV_VARIABLE];
  const fromEnv = text === undefined || text.trim() === "" ? Number.NaN : Number(text);
  return isSeed(fromEnv) ? fromEnv : DEFAULT_FUZZ_SEED;
}

/** One step of splitmix32: the next state and its mixed output. */
function splitmix(state: number): readonly [number, number] {
  const next = (state + 0x9e3779b9) >>> 0;
  let z = next;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return [next, (z ^ (z >>> 16)) >>> 0];
}

/** A value as a comparable text (`undefined` for an absent one). */
export const keyOf = (value: unknown): string =>
  value === undefined ? "undefined" : JSON.stringify(value);

/** A 32-bit hash of a text (FNV-1a), for `fork`. */
function hashOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193) >>> 0;
  }
  return hash;
}

/** A deterministic random source: `next()` in [0, 1) and the helpers built on it. */
export class FuzzRng {
  #a: number;
  #b: number;
  #c: number;
  #d: number;

  /** `seed` is a number from 0 (a safe integer); a text derived from it makes a fork. */
  constructor(
    readonly seed: number,
    private readonly stream = 0,
  ) {
    let state = ((seed >>> 0) ^ Math.imul(stream, 0x27d4eb2f)) >>> 0;
    const high = Math.floor(seed / TWO_POW_32) >>> 0;
    state = (state ^ high) >>> 0;
    const words: number[] = [];
    for (let word = 0; word < 4; word += 1) {
      const [after, out] = splitmix(state);
      state = after;
      words.push(out);
    }
    this.#a = words[0] ?? 0;
    this.#b = words[1] ?? 0;
    this.#c = words[2] ?? 0;
    this.#d = words[3] ?? 1;
    for (let warm = 0; warm < 12; warm += 1) this.next();
  }

  /** The next number in [0, 1). */
  next(): number {
    const t = (((this.#a + this.#b) >>> 0) + this.#d) >>> 0;
    this.#d = (this.#d + 1) >>> 0;
    this.#a = this.#b ^ (this.#b >>> 9);
    this.#b = (this.#c + (this.#c << 3)) >>> 0;
    this.#c = ((this.#c << 21) | (this.#c >>> 11)) >>> 0;
    this.#c = (this.#c + t) >>> 0;
    return t / TWO_POW_32;
  }

  /** A whole number from `min` to `max`, both included. */
  int(min: number, max: number): number {
    if (max < min) throw new RangeError(`int(${String(min)}, ${String(max)}): max is below min`);
    const span = max - min + 1;
    // a span beyond 2^53 cannot be hit evenly: the double's own resolution is all there is
    return min + Math.min(span - 1, Math.floor(this.next() * span));
  }

  /** One of `items` (never empty). */
  pick<T>(items: readonly T[]): T {
    const item = items[this.int(0, items.length - 1)];
    if (item === undefined) throw new RangeError("pick([]): nothing to pick");
    return item;
  }

  /** `true` with the chance `probability` (default one half). */
  chance(probability = 0.5): boolean {
    return this.next() < probability;
  }

  /**
   * A generator of its own for `label` under this one: the same seed, lineage and label always give
   * the same numbers, whatever this one drew before.
   */
  fork(label: string): FuzzRng {
    return new FuzzRng(this.seed, hashOf(`${String(this.stream)}/${label}`));
  }
}
