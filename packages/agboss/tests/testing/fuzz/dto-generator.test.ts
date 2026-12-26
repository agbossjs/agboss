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
import { generateDtoValues, dtoValuesWith } from "../../../src/testing/fuzz/dto-generator.js";
import { FileDto } from "../../../src/dto/standard/file.js";
import { markOpen } from "../../../src/dto/metadata.js";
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
      /\[fuzz\.dto-unsatisfiable\] UnreadablePatternDto: field "name": its pattern cannot be generated: a look-around/,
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

class TwoFlagsDto {
  @Bool() a!: boolean;
  @Bool() b!: boolean;
}

describe("generateDtoValues' search", () => {
  it("stops at the count, mixes only past the boundary set, within its attempts", () => {
    expect(generateDtoValues(TwoFlagsDto, { seed: 1, count: 3 })).toEqual([
      { a: true, b: true },
      { a: false, b: true },
      { a: true, b: false },
    ]);
    expect(generateDtoValues(TwoFlagsDto, { seed: 1, count: 4 })).toHaveLength(4);
    expect(generateDtoValues(TwoFlagsDto, { seed: 1, count: 9 })).toHaveLength(4);
    expect(
      generateDtoValues(TwoFlagsDto, { seed: 1, count: 9, maxValidateAttempts: 0 }),
    ).toHaveLength(3);
    expect(generateDtoValues(TwoFlagsDto, { seed: 1, includeBoundaries: false, count: 1 })).toEqual(
      [{ a: true, b: true }],
    );
  });

  it("gives an open DTO an empty object", () => {
    class OpenDto {
      readonly open = true;
    }
    markOpen(OpenDto);
    expect(generateDtoValues(OpenDto, { seed: 1 })).toEqual([{}]);
  });
});

class InnerDto {
  @KeyText({ maxLength: 4 }) code!: string;
}

class OuterDto {
  @Nested(InnerDto) inner!: InnerDto;
  @Enum(["a", "b", "c"]) x!: "a" | "b" | "c";
  @Enum(["p", "q", "r"]) y!: "p" | "q" | "r";
}

@Validate(() => false)
class NeverDto {
  @Enum(["a"]) x!: "a";
}

describe("generateDtoValues, exactly", () => {
  it("gives the nominal value, one per boundary of each field, then seeded mixes", () => {
    const outer = (code: string, x: string, y: string) => ({ inner: { code }, x, y });
    expect(generateDtoValues(OuterDto, { seed: 3, count: 10 })).toEqual([
      outer("NfHF", "a", "p"),
      outer("5", "a", "p"),
      outer("VA", "a", "p"),
      outer("t_m", "a", "p"),
      outer("NfHF", "b", "p"),
      outer("NfHF", "c", "p"),
      outer("NfHF", "a", "q"),
      outer("NfHF", "a", "r"),
      outer("5", "c", "r"),
      outer("t_m", "c", "r"),
    ]);
  });

  it("names the attempts and the last refusal of a DTO no value satisfies", () => {
    expect(() => generateDtoValues(NeverDto, { seed: 1 })).toThrow(
      "[fuzz.dto-unsatisfiable] NeverDto: no value passes its checks after 128 attempts — invalid NeverDto: (root): validation failed (seed 1)",
    );
    expect(() => generateDtoValues(NeverDto, { seed: 1, maxValidateAttempts: 4 })).toThrow(
      "after 4 attempts",
    );
  });

  it("offers a DTO's own examples only", () => {
    const examples = new Map([[TwoFlagsDto, [{ a: false, b: false }]]]);
    expect(
      generateDtoValues(RangeDto, { seed: 1, count: 1, dtoExamples: examples }),
    ).not.toContainEqual({
      a: false,
      b: false,
    });
    expect(generateDtoValues(TwoFlagsDto, { seed: 1, count: 1, dtoExamples: examples })[0]).toEqual(
      {
        a: false,
        b: false,
      },
    );
  });

  it("handles file DTOs directly and keeps overfull file values only when none fit maxFiles", () => {
    const file = FileDto.fromBytes(Buffer.from("hi"), { mediaType: "text/csv", filename: "a.csv" });
    const files = new Map([[FileDto, { values: [file], maxFiles: 1 }]]);
    expect(dtoValuesWith(FileDto, new FuzzRng(1), { files })).toEqual([file]);

    class TwoFilesDto {
      @Nested(FileDto) first!: FileDto;
      @Nested(FileDto) second!: FileDto;
    }
    const twoFiles = new Map<
      typeof FileDto | typeof TwoFilesDto,
      { values: FileDto[]; maxFiles: number }
    >([
      [FileDto, { values: [file], maxFiles: 1 }],
      [TwoFilesDto, { values: [file], maxFiles: 1 }],
    ]);
    expect(dtoValuesWith(TwoFilesDto, new FuzzRng(1), { files: twoFiles })).toEqual([
      { first: file, second: file },
    ]);

    class MaybeTwoFilesDto {
      @Nested(FileDto) first!: FileDto;
      @Nested(FileDto, { optional: true }) second?: FileDto;
    }
    const maybeFiles = new Map<
      typeof FileDto | typeof MaybeTwoFilesDto,
      { values: FileDto[]; maxFiles: number }
    >([
      [FileDto, { values: [file], maxFiles: 1 }],
      [MaybeTwoFilesDto, { values: [file], maxFiles: 1 }],
    ]);
    const examples = new Map([[MaybeTwoFilesDto, [{ first: file, second: file }]]]);
    const kept = dtoValuesWith(MaybeTwoFilesDto, new FuzzRng(1), {
      files: maybeFiles,
      dtoExamples: examples,
    });
    expect(kept).toEqual([{ first: file }]);
  });
});
