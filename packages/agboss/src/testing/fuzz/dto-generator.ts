import { fieldsOf, isOpen } from "../../dto/metadata.js";
import { validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import { fieldCandidates, UnsatisfiableFieldError, type FieldCandidates } from "./dto-fields.js";
import { DtoFuzzError } from "./fuzz-errors.js";
import { FuzzRng, fuzzSeedOf, keyOf } from "./fuzz-rng.js";

/**
 * `generateDtoValues(Dto, { seed })` (#1623): deterministic, seeded values of a `@Dto` — the
 * nominal one first, then one per boundary of each field (every other field nominal), then seeded
 * mixes up to `count` — each checked by the DTO's own `validate()` (its `@Validate` checks too) and
 * returned as it hydrates. A DTO no candidate passes is `[fuzz.dto-unsatisfiable]`.
 */

/** What `generateDtoValues` takes. */
export interface FuzzDtoOptions {
  /** The seed; default `AGBOSS_FUZZ_SEED` when it holds a whole number, else `DEFAULT_FUZZ_SEED`. */
  readonly seed?: number;
  /** At least this many distinct values (fewer only when the DTO has fewer); default the boundary set, at least 4. */
  readonly count?: number;
  /** Whether the boundary values are made (default `true`); `false` gives the nominal and seeded mixes only. */
  readonly includeBoundaries?: boolean;
  /** How many seeded mixes are tried before the DTO is called unsatisfiable (default 128). */
  readonly maxValidateAttempts?: number;
  /** Raw values of a DTO that come first, as given (each still validated). */
  readonly dtoExamples?: ReadonlyMap<DtoClass, readonly unknown[]>;
}

const DEFAULT_COUNT = 4;
const DEFAULT_ATTEMPTS = 128;

type Raw = Record<string, unknown>;

/** The plain object of one choice per field (an absent optional field left out). */
function rawOf(names: readonly string[], picks: readonly unknown[]): Raw {
  const raw: Raw = {};
  names.forEach((name, at) => {
    const value = picks[at];
    if (value !== undefined) raw[name] = value;
  });
  return raw;
}

/** The first value of a field's candidates: nominal, else its first boundary. */
const firstOf = (candidates: FieldCandidates): unknown =>
  candidates.nominal[0] ?? candidates.boundary[0];

/** The nominal object, then one object per boundary value of each field. */
function boundarySet(
  names: readonly string[],
  table: readonly FieldCandidates[],
  withBoundaries: boolean,
): Raw[] {
  const nominal = table.map(firstOf);
  const out = [rawOf(names, nominal)];
  if (!withBoundaries) return out;
  table.forEach((candidates, at) => {
    for (const value of [...candidates.nominal.slice(1), ...candidates.boundary]) {
      const picks = [...nominal];
      picks[at] = value;
      out.push(rawOf(names, picks));
    }
  });
  return out;
}

/** A seeded mix: each field's value picked from all its candidates. */
function mixOf(names: readonly string[], table: readonly FieldCandidates[], rng: FuzzRng): Raw {
  return rawOf(
    names,
    table.map((candidates) => {
      const all = [...candidates.nominal, ...candidates.boundary];
      return all.length === 0 ? undefined : rng.pick(all);
    }),
  );
}

/** The candidates of every field, an unsatisfiable field named as the DTO's constraint. */
function tableOf(dto: DtoClass, rng: FuzzRng, nested: (d: DtoClass) => readonly unknown[]) {
  try {
    return fieldsOf(dto).map((field) => ({
      name: field.name,
      candidates: fieldCandidates(field, rng.fork(`field:${field.name}`), nested),
    }));
  } catch (error) {
    if (error instanceof UnsatisfiableFieldError)
      throw new DtoFuzzError(dto.name, error.message, rng.seed, error);
    throw error;
  }
}

/** Keeps the valid ones of `raws` in `found`, the last refusal remembered. */
class Collector {
  readonly found = new Map<string, unknown>();
  lastRefusal: unknown;

  constructor(private readonly dto: DtoClass) {}

  offer(raw: unknown): void {
    const key = keyOf(raw);
    if (this.found.has(key)) return;
    try {
      this.found.set(key, validate(this.dto, raw));
    } catch (error) {
      this.lastRefusal = error;
    }
  }
}

/** The DTO's own values: its examples, its boundary set, then seeded mixes up to `count`. */
function collect(
  dto: DtoClass,
  rng: FuzzRng,
  options: FuzzDtoOptions,
  nested: NestedOf,
): Collector {
  const table = tableOf(dto, rng, nested);
  const names = table.map((entry) => entry.name);
  const candidates = table.map((entry) => entry.candidates);
  const collector = new Collector(dto);
  for (const example of options.dtoExamples?.get(dto) ?? []) collector.offer(example);
  for (const raw of boundarySet(names, candidates, options.includeBoundaries ?? true))
    collector.offer(raw);
  const wanted = options.count ?? DEFAULT_COUNT;
  const mixes = rng.fork("mixes");
  const attempts = options.maxValidateAttempts ?? DEFAULT_ATTEMPTS;
  for (let tried = 0; tried < attempts && collector.found.size < wanted; tried += 1)
    collector.offer(mixOf(names, candidates, mixes));
  return collector;
}

type NestedOf = (dto: DtoClass) => readonly unknown[];

/** The values of `dto` under an already resolved seed (the recursion of nested DTOs). */
function valuesOf(dto: DtoClass, rng: FuzzRng, options: FuzzDtoOptions): readonly unknown[] {
  if (isOpen(dto)) return [{}];
  const nested = (inner: DtoClass): readonly unknown[] =>
    valuesOf(inner, rng.fork(`dto:${inner.name}`), options);
  const collector = collect(dto, rng, options, nested);
  if (collector.found.size > 0) return [...collector.found.values()];
  const refusal = collector.lastRefusal;
  const why = refusal instanceof Error ? refusal.message : "no candidate";
  const attempts = options.maxValidateAttempts ?? DEFAULT_ATTEMPTS;
  throw new DtoFuzzError(
    dto.name,
    `no value passes its checks after ${String(attempts)} attempts — ${why}`,
    rng.seed,
    refusal,
  );
}

/**
 * Deterministic, seeded values of `dto` that pass its `validate()`: the nominal value, its boundary
 * values, then seeded mixes. The same seed gives the same values on every machine.
 */
export function generateDtoValues<TDto extends DtoClass>(
  dto: TDto,
  options: FuzzDtoOptions = {},
): readonly InstanceType<TDto>[] {
  const seed = fuzzSeedOf(options.seed);
  return valuesOf(
    dto,
    new FuzzRng(seed).fork(`dto:${dto.name}`),
    options,
  ) as readonly InstanceType<TDto>[];
}

/** The values of `dto` under a generator the caller forked (the path fuzzer's). */
export const dtoValuesWith = (
  dto: DtoClass,
  rng: FuzzRng,
  options: FuzzDtoOptions = {},
): readonly unknown[] => valuesOf(dto, rng.fork(`dto:${dto.name}`), options);
