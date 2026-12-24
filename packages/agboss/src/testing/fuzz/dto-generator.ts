import { fieldsOf } from "../../dto/metadata.js";
import { validate } from "../../dto/schema.js";
import type { DtoClass, FieldSpec } from "../../dto/types.js";
import { fieldCandidates, type FieldCandidates, type NestedValues } from "./dto-fields.js";
import { DtoFuzzError } from "./fuzz-errors.js";
import { fileCountOf, isFile, type FilesByDto, type FuzzedFiles } from "./file-values.js";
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

/** The options with what the path fuzzer adds: the files the agents of a workflow take. */
export interface GeneratorOptions extends FuzzDtoOptions {
  readonly files?: FilesByDto | undefined;
}

const DEFAULT_COUNT = 4;
const DEFAULT_ATTEMPTS = 128;

type Raw = Record<string, unknown>;

/** The plain object of one choice per field (an absent optional field `undefined`). */
const rawOf = (names: readonly string[], picks: readonly unknown[]): Raw =>
  Object.fromEntries(names.map((name, at) => [name, picks[at]]));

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
    // the nominal value again is the nominal object again, which the collector keeps once
    for (const value of [...candidates.nominal, ...candidates.boundary]) {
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
    table.map((candidates) => rng.pick([...candidates.nominal, ...candidates.boundary])),
  );
}

/** One field's candidates; what they cannot be made of is the DTO's constraint, named with its cause. */
function candidatesOf(dto: DtoClass, field: FieldSpec, rng: FuzzRng, nested: NestedValues) {
  try {
    return fieldCandidates(field, rng.fork(`field:${field.name}`), nested);
  } catch (error) {
    throw new DtoFuzzError({
      dto: dto.name,
      constraint: `field "${field.name}": ${(error as Error).message}`,
      seed: rng.seed,
      cause: error,
    });
  }
}

/** The candidates of every field. */
const tableOf = (dto: DtoClass, rng: FuzzRng, nested: NestedValues) =>
  fieldsOf(dto).map((field) => ({
    name: field.name,
    candidates: candidatesOf(dto, field, rng, nested),
  }));

/** Keeps the valid ones of the values offered in `found`, one per value, the last refusal remembered. */
class Collector {
  readonly found = new Map<string, unknown>();
  lastRefusal: unknown;

  readonly #maxFiles: number;
  readonly #overfull: unknown[] = [];

  constructor(
    private readonly dto: DtoClass,
    files: FilesByDto | undefined,
  ) {
    this.#maxFiles = files?.get(dto)?.maxFiles ?? Infinity;
  }

  offer(raw: unknown): void {
    if (fileCountOf(this.dto, raw as Raw) > this.#maxFiles) this.#overfull.push(raw);
    else this.#keep(raw);
  }

  /** The values, those with more files than the agents take at once only when the DTO has no other. */
  values(): readonly unknown[] {
    if (this.found.size === 0) for (const raw of this.#overfull) this.#keep(raw);
    return [...this.found.values()];
  }

  #keep(raw: unknown): void {
    try {
      this.found.set(keyOf(raw), validate(this.dto, raw));
    } catch (error) {
      this.lastRefusal = error;
    }
  }
}

/** The DTO's own values: its examples, its boundary set, then seeded mixes up to `count`. */
function collect(
  dto: DtoClass,
  rng: FuzzRng,
  options: GeneratorOptions,
  nested: NestedValues,
): Collector {
  const table = tableOf(dto, rng, nested);
  const names = table.map((entry) => entry.name);
  const candidates = table.map((entry) => entry.candidates);
  const collector = new Collector(dto, options.files);
  options.dtoExamples?.get(dto)?.forEach((example) => {
    collector.offer(example);
  });
  for (const raw of boundarySet(names, candidates, options.includeBoundaries ?? true))
    collector.offer(raw);
  const wanted = options.count ?? DEFAULT_COUNT;
  const mixes = rng.fork("mixes");
  const attempts = options.maxValidateAttempts ?? DEFAULT_ATTEMPTS;
  for (let tried = 0; tried < attempts && collector.found.size < wanted; tried += 1)
    collector.offer(mixOf(names, candidates, mixes));
  return collector;
}

/** The values of `dto` under an already resolved seed (the recursion of nested DTOs). */
function valuesOf(dto: DtoClass, rng: FuzzRng, options: GeneratorOptions): readonly unknown[] {
  const files = options.files?.get(dto);
  const filesOf = (file: DtoClass, given: FuzzedFiles): readonly unknown[] => [
    ...(options.dtoExamples?.get(file) ?? []),
    ...given.values,
  ];
  if (files !== undefined && isFile(dto)) return filesOf(dto, files);
  // an open DTO (no fields) gives `{}` alone: the one mix of no fields
  const nested = (inner: DtoClass): readonly unknown[] =>
    files !== undefined && isFile(inner)
      ? filesOf(inner, files)
      : valuesOf(inner, rng.fork(`dto:${inner.name}`), options);
  const collector = collect(dto, rng, options, nested);
  const values = collector.values();
  if (values.length > 0) return values;
  // nothing kept: every value offered was refused
  const refusal = collector.lastRefusal as Error;
  const why = refusal.message;
  const attempts = options.maxValidateAttempts ?? DEFAULT_ATTEMPTS;
  throw new DtoFuzzError({
    dto: dto.name,
    constraint: `no value passes its checks after ${String(attempts)} attempts — ${why}`,
    seed: rng.seed,
    cause: refusal,
  });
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
  options: GeneratorOptions = {},
): readonly unknown[] => valuesOf(dto, rng.fork(`dto:${dto.name}`), options);
