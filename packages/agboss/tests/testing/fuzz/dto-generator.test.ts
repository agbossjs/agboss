import { describe, expect, it } from "vitest";
import {
  Bool,
  CountryCode,
  CurrencyCode,
  DecimalString,
  Email,
  Enum,
  Float,
  Integer,
  IsoDate,
  IsoDateTime,
  IsoDuration,
  KeyText,
  List,
  MediaType,
  Nested,
  PhoneNumber,
  Text,
  TimeZone,
  Url,
  Uuid,
  Validate,
  validate,
} from "../../../src/dto/index.js";
import { generateDtoValues } from "../../../src/testing/fuzz/dto-generator.js";
import { DtoFuzzError } from "../../../src/testing/fuzz/fuzz-errors.js";
import {
  DEFAULT_FUZZ_SEED,
  FUZZ_SEED_ENV_VARIABLE,
  FuzzRng,
  fuzzSeedOf,
} from "../../../src/testing/fuzz/fuzz-rng.js";

/** #1623 AC1 — seeded valid and boundary values of every field decorator. */

class LineDto {
  @KeyText({ minLength: 2, maxLength: 12, pattern: /^[a-z]{2}-\d{1,4}$/ })
  sku!: string;

  @Integer({ min: 1, max: 9 })
  quantity!: number;
}

class EveryFieldDto {
  @Text({ minLength: 1, maxLength: 20 }) name!: string;
  @Text({ pattern: /^[A-Z]{2}-\d{4}$/ }) code!: string;
  @Integer({ min: -5, max: 5 }) delta!: number;
  @Float({ min: 0, max: 1 }) ratio!: number;
  @Bool() isRush!: boolean;
  @Email() email!: string;
  @Url() site!: string;
  @Uuid() id!: string;
  @IsoDate() day!: string;
  @IsoDateTime() at!: string;
  @IsoDuration() wait!: string;
  @DecimalString({ scale: 2 }) price!: string;
  @CurrencyCode() currency!: string;
  @CountryCode() country!: string;
  @PhoneNumber() phone!: string;
  @MediaType() media!: string;
  @TimeZone() zone!: string;
  @KeyText({ maxLength: 8 }) key!: string;
  @Enum(["low", "high", "urgent"]) priority!: "low" | "high" | "urgent";
  @List(LineDto, { minItems: 1, maxItems: 3 }) lines!: LineDto[];
  @Nested(LineDto, { optional: true }) extra?: LineDto;
  @Text({ optional: true }) note?: string;
}

/** A cross-field check the generator must meet by its mixes. */
@Validate<RangeDto>((value) => value.from <= value.to || "from after to")
class RangeDto {
  @Integer({ min: 0, max: 10 }) from!: number;
  @Integer({ min: 0, max: 10 }) to!: number;
}

@Validate(() => false)
class ImpossibleDto {
  @Text() name!: string;
}

class UnreadablePatternDto {
  @Text({ pattern: /^(?=a)a$/ }) name!: string;
}

describe("generateDtoValues", () => {
  it("generates valid and boundary DTOs across all decorators with seed", () => {
    const values = generateDtoValues(EveryFieldDto, { seed: 42 });
    expect(values.length).toBeGreaterThanOrEqual(4);
    for (const value of values) expect(() => validate(EveryFieldDto, value)).not.toThrow();
    // the same seed gives the same values; another seed others
    expect(generateDtoValues(EveryFieldDto, { seed: 42 })).toEqual(values);
    expect(generateDtoValues(EveryFieldDto, { seed: 43 })).not.toEqual(values);
    // every enum value, the optional field absent and present, the integer's edges, the list's sizes
    const priorities = new Set(values.map((value) => value.priority));
    expect([...priorities].sort()).toEqual(["high", "low", "urgent"]);
    expect(values.some((value) => value.note === undefined)).toBe(true);
    expect(values.some((value) => value.note !== undefined)).toBe(true);
    expect(values.some((value) => value.extra === undefined)).toBe(true);
    const deltas = values.map((value) => value.delta);
    expect(deltas).toContain(-5);
    expect(deltas).toContain(5);
    const sizes = values.map((value) => value.lines.length);
    expect(sizes).toContain(1);
    expect(sizes).toContain(3);
    for (const value of values) expect(value.code).toMatch(/^[A-Z]{2}-\d{4}$/);
  });

  it("meets @Validate checks with seeded mixes and keeps -0 out", () => {
    const values = generateDtoValues(RangeDto, { seed: 7, count: 6 });
    expect(values.length).toBeGreaterThanOrEqual(6);
    for (const value of values) {
      expect(value.from).toBeLessThanOrEqual(value.to);
      expect(Object.is(value.from, -0)).toBe(false);
    }
  });

  it("fails fast with [fuzz.dto-unsatisfiable] naming the DTO", () => {
    expect(() => generateDtoValues(ImpossibleDto, { seed: 1, maxValidateAttempts: 4 })).toThrow(
      DtoFuzzError,
    );
    expect(() => generateDtoValues(ImpossibleDto, { seed: 1, maxValidateAttempts: 4 })).toThrow(
      /\[fuzz\.dto-unsatisfiable\] ImpossibleDto: .*seed 1/,
    );
    expect(() => generateDtoValues(UnreadablePatternDto, { seed: 1 })).toThrow(
      /\[fuzz\.dto-unsatisfiable\] UnreadablePatternDto: field "name": its pattern cannot be generated/,
    );
  });

  it("takes examples first and boundaries only when asked", () => {
    const examples = new Map([[RangeDto, [{ from: 3, to: 4 }]]]);
    const [first] = generateDtoValues(RangeDto, { seed: 1, dtoExamples: examples });
    expect(first).toEqual({ from: 3, to: 4 });
    const plain = generateDtoValues(RangeDto, { seed: 1, includeBoundaries: false, count: 1 });
    expect(plain).toHaveLength(1);
  });
});

describe("the fuzz seed", () => {
  it("reads AGBOSS_FUZZ_SEED when no seed is given, else the default", () => {
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "99" })).toBe(99);
    expect(fuzzSeedOf(undefined, { [FUZZ_SEED_ENV_VARIABLE]: "x" })).toBe(DEFAULT_FUZZ_SEED);
    expect(fuzzSeedOf(5, { [FUZZ_SEED_ENV_VARIABLE]: "99" })).toBe(5);
    expect(() => fuzzSeedOf(-1)).toThrow(RangeError);
    expect(() => fuzzSeedOf(1.5)).toThrow(RangeError);
  });

  it("forks streams that do not shift each other", () => {
    const one = new FuzzRng(3);
    const a = one.fork("a").next();
    one.next();
    expect(one.fork("a").next()).toBe(a);
    expect(new FuzzRng(3).fork("b").next()).not.toBe(a);
    expect(() => new FuzzRng(1).int(2, 1)).toThrow(RangeError);
    expect(() => new FuzzRng(1).pick([])).toThrow(RangeError);
  });
});
