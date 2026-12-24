/**
 * The seeded generator of the fuzzers (#1623): an FNV-1a-seeded mulberry32, so the same `seed` gives
 * the same numbers on every OS and Node version — no `Math.random()`, no wall clock. A fuzzer
 * forks one generator per path or field (`fork(label)`), so adding a case never shifts the values
 * another case gets.
 */

/** The name of the variable `agboss test --seed <n>` sets and the fuzzers read (#1623). */
export const FUZZ_SEED_ENV_VARIABLE = "AGBOSS_FUZZ_SEED";

/** The variable `agboss test --fuzz` sets (#1625): the fuzz suites of a project run when it is `1`. */
export const FUZZ_ENV_VARIABLE = "AGBOSS_FUZZ";

/** The seed a fuzzer uses when it is given none and the environment has none. */
export const DEFAULT_FUZZ_SEED = 0xa6b055;

const TWO_POW_32 = 2 ** 32;

/** Whether `seed` is a seed: a safe integer from 0. */
const isSeed = (seed: number): boolean => Number.isSafeInteger(seed) && seed >= 0;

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

/** A value as a comparable text (`undefined` for an absent one). */
export const keyOf = (value: unknown): string =>
  value === undefined ? "undefined" : JSON.stringify(value);

/** A 32-bit hash of a text (FNV-1a): a generator's state, a fork's stream. */
function hashOf(text: string): number {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash;
}

/** A deterministic random source (mulberry32): `next()` in [0, 1) and the helpers built on it. */
export class FuzzRng {
  #state: number;

  /** `seed` is a number from 0 (a safe integer, every bit of it used); `stream` tells forks apart. */
  constructor(
    readonly seed: number,
    private readonly stream = 0,
  ) {
    this.#state = hashOf(`${String(seed)}/${String(stream)}`);
  }

  /** The next number in [0, 1). */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / TWO_POW_32;
  }

  /** A whole number from `min` to `max`, both included. */
  int(min: number, max: number): number {
    if (max < min) throw new RangeError(`int(${String(min)}, ${String(max)}): max is below min`);
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** One of `items` (never empty; an item may itself be `undefined`). */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RangeError("pick([]): nothing to pick");
    return items[this.int(0, items.length - 1)] as T;
  }

  /**
   * A generator of its own for `label` under this one: the same seed, lineage and label always give
   * the same numbers, whatever this one drew before.
   */
  fork(label: string): FuzzRng {
    return new FuzzRng(this.seed, hashOf(`${String(this.stream)}/${label}`));
  }
}
