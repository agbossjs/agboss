/**
 * #1457 (shard `dto`): the DTO declarations, the schema they make, validation and hydration, the redaction of a value —
 * each format's message and pattern, each rule of a `@Validate` result, the registration check, the walks of the masks
 * and the order of a reference cycle, on hand-built values.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConfigError, ValidationError } from "../../src/index.js";
import {
  Bool,
  CurrencyCode,
  DecimalString,
  Integer,
  IsoDateTime,
  KeyText,
  List,
  MediaType,
  Nested,
  PhoneNumber,
  CountryCode,
  Text,
  TimeZone,
  Validate,
} from "../../src/dto/index.js";
import { COUNTRY_CODES, CURRENCY_CODES, minorUnitsOf } from "../../src/dto/codes.js";
import { PingDto } from "./fixtures-cycles.js";
import { dtoCycleOf } from "../../src/dto/cycles.js";
import { pathOf } from "../../src/dto/errors.js";
import { scalarSchemas } from "../../src/dto/formats.js";
import { hydrated, hydratedIfDto } from "../../src/dto/hydrate.js";
import {
  DTO_PROTOTYPE,
  fieldsOf,
  isDtoClass,
  recordCheck,
  recordField,
  registerDto,
} from "../../src/dto/metadata.js";
import { isDtoOrPlainObject, isWalkable, likeOriginal } from "../../src/dto/plain.js";
import {
  displayMask,
  dtoOf,
  fieldLabelOf,
  hasSensitiveFields,
  maskDto,
  maskedDtoValue,
  redactedArguments,
  redactedDto,
  type FieldMask,
} from "../../src/dto/redact.js";
import {
  fieldsSchemaOf,
  jsonSchemaOf,
  objectSchemaOf,
  schemaOf,
  strictMatchOf,
  validate,
} from "../../src/dto/schema.js";
import type { DtoClass, FieldSpec } from "../../src/dto/types.js";
import { KEY_TEXT_RULE_TEXT, KeyTextRule } from "../../src/core/key-text-rule.js";
import { ambiguousPairOf, canBeBoth } from "../../src/dto/ambiguity.js";
import {
  File,
  FileDto,
  fileFieldsOf,
  hasFileAtAnyDepth,
  inputClassOf,
  nestedFileFieldsOf,
} from "../../src/dto/standard/file.js";
import { WorkflowFinishTextDto } from "../../src/dto/standard/framework.js";
import { METADATA_KEY } from "../../src/polyfills/symbol-metadata.js";
import { PiiAction } from "../../src/pii/actions.js";

/** The reasons a scalar schema gives a value, in order; `[]` when it accepts. */
const reasonsOf = (kind: keyof typeof scalarSchemas, value: unknown, settings = {}): string[] => {
  const parsed = scalarSchemas[kind](settings).safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
};

const issuesOfValidate = (dto: Parameters<typeof validate>[0], raw: unknown) => {
  try {
    validate(dto, raw);
  } catch (error) {
    if (error instanceof ValidationError.DtoInvalid) return error.issues;
    throw error;
  }
  return [];
};

describe("the formats' own messages", () => {
  const WITHOUT_OFFSET =
    "dto.date-time-without-offset: a date-time needs an offset or Z, e.g. 2026-10-01T09:00:00+03:00";
  const NOT_DATE_TIME = "not an ISO 8601 date-time, e.g. 2026-10-01T09:00:00+03:00";

  it("a date-time with no offset says so, in each of its local forms", () => {
    for (const local of [
      "2026-10-01T09:00",
      "2026-10-01T09:00:12",
      "2026-10-01T09:00:12.5",
      "2026-10-01T09:00:12.567",
    ])
      expect(reasonsOf("date-time", local)).toEqual([WITHOUT_OFFSET]);
  });

  it("what is no date-time at all, or only starts or ends like one, says that", () => {
    for (const text of [
      "tomorrow",
      "x2026-10-01T09:00",
      "2026-10-01T09:00x",
      "2026-10-01T09:00:1",
      "2026-10-01T09:00:12.",
      "2026-10-01T09:00:12.x",
      "2026-10-01T09:00:xx",
    ])
      expect(reasonsOf("date-time", text)).toEqual([NOT_DATE_TIME]);
    expect(reasonsOf("date-time", "2026-10-01T09:00:00Z")).toEqual([]);
    expect(reasonsOf("date-time", "2026-10-01T09:00:00.123+03:00")).toEqual([]);
  });

  it("a decimal string tells its scale, or that it has none", () => {
    expect(reasonsOf("decimal-string", "1.234", { scale: 2 })).toEqual([
      "not a decimal number with at most 2 digits after the point",
    ]);
    expect(reasonsOf("decimal-string", "1.2.3")).toEqual(["not a decimal number, e.g. 19.99"]);
    expect(reasonsOf("decimal-string", "-1.25", { scale: 2 })).toEqual([]);
    expect(reasonsOf("decimal-string", "1.2345678")).toEqual([]);
    expect(reasonsOf("decimal-string", "7", { scale: 2 })).toEqual([]);
  });

  it("a currency or country code is one issue: the pattern and the list say the same, and the pattern stops the list", () => {
    expect(reasonsOf("currency-code", "usd")).toEqual(["not an ISO 4217 currency code, e.g. USD"]);
    expect(reasonsOf("currency-code", "ABC")).toEqual(["not an ISO 4217 currency code, e.g. USD"]);
    expect(reasonsOf("currency-code", "USD")).toEqual([]);
    expect(reasonsOf("country-code", "il")).toEqual([
      "not an ISO 3166-1 alpha-2 country code, e.g. IL",
    ]);
    expect(reasonsOf("country-code", "XX")).toEqual([
      "not an ISO 3166-1 alpha-2 country code, e.g. IL",
    ]);
    expect(reasonsOf("country-code", "IL")).toEqual([]);
  });

  it("a phone number, a media type and a time zone each say what they are", () => {
    expect(reasonsOf("phone-number", "0521234567")).toEqual([
      "not a phone number in E.164, e.g. +972521234567",
    ]);
    expect(reasonsOf("media-type", "pdf")).toEqual(["not a media type, e.g. application/pdf"]);
    expect(reasonsOf("time-zone", "Mars/Olympus")).toEqual([
      "not an IANA time zone, e.g. Asia/Jerusalem",
    ]);
    expect(reasonsOf("time-zone", "UTC")).toEqual([]);
  });

  it("the patterns the model reads are anchored at both ends", () => {
    class Formats {
      @CurrencyCode() currency!: string;
      @CountryCode() country!: string;
      @PhoneNumber() phone!: string;
      @MediaType() type!: string;
      @TimeZone() zone!: string;
    }
    const properties = jsonSchemaOf(Formats).properties as Record<string, { pattern?: string }>;
    expect(properties.currency?.pattern).toBe("^[A-Z]{3}$");
    expect(properties.country?.pattern).toBe("^[A-Z]{2}$");
    expect(properties.phone?.pattern).toBe("^\\+[1-9]\\d{1,14}$");
    expect(properties.type?.pattern).toBe(
      "^[a-z0-9][a-z0-9!#$&^_.+-]*\\/[a-z0-9][a-z0-9!#$&^_.+-]*$",
    );
  });

  it("a phone number and a media type refuse what starts or ends like one", () => {
    expect(reasonsOf("phone-number", "+972521234567")).toEqual([]);
    expect(reasonsOf("phone-number", "x+972521234567")).not.toEqual([]);
    expect(reasonsOf("phone-number", "+972521234567x")).not.toEqual([]);
    expect(reasonsOf("phone-number", "+1234567890123456")).not.toEqual([]);
    expect(reasonsOf("media-type", "application/pdf")).toEqual([]);
    expect(reasonsOf("media-type", "Application/PDF")).toEqual([]);
    expect(reasonsOf("media-type", " application/pdf")).not.toEqual([]);
    expect(reasonsOf("media-type", "application/pdf ")).not.toEqual([]);
    expect(reasonsOf("media-type", "application/")).not.toEqual([]);
    expect(reasonsOf("media-type", "/pdf")).not.toEqual([]);
  });

  it("a text keeps each limit it was given, and none it was not", () => {
    expect(reasonsOf("text", "a", { minLength: 2 })).toHaveLength(1);
    expect(reasonsOf("text", "ab", { minLength: 2 })).toEqual([]);
    expect(reasonsOf("text", "abc", { maxLength: 2 })).toHaveLength(1);
    expect(reasonsOf("text", "ab", { maxLength: 2 })).toEqual([]);
    expect(reasonsOf("text", "ab", { pattern: /^a$/ })).toHaveLength(1);
    expect(reasonsOf("text", "a", { pattern: /^a$/ })).toEqual([]);
    expect(reasonsOf("text", "", {})).toEqual([]);
    expect(reasonsOf("text", "x".repeat(1000), {})).toEqual([]);
  });

  it("a number keeps its bounds, an integer only integers", () => {
    expect(reasonsOf("integer", 0, { max: 5 })).toEqual([]);
    expect(reasonsOf("integer", 6, { max: 5 })).toHaveLength(1);
    expect(reasonsOf("integer", 0, { min: 1 })).toHaveLength(1);
    expect(reasonsOf("decimal", 6.5, { max: 6 })).toHaveLength(1);
    expect(reasonsOf("decimal", 6.5, { min: 1, max: 7 })).toEqual([]);
    expect(reasonsOf("integer", 1.5, {})).toHaveLength(1);
    expect(reasonsOf("integer", -1000, {})).toEqual([]);
  });

  it("a key text names the rule it breaks, or its syntax", () => {
    expect(reasonsOf("key-text", "")).toEqual([KEY_TEXT_RULE_TEXT[KeyTextRule.Length]]);
    expect(reasonsOf("key-text", "a b")).toEqual([
      "it must use only the characters a-z, A-Z, 0-9, '.', '_', ':' and '-'",
    ]);
    expect(reasonsOf("key-text", "a.b_c:d-e9")).toEqual([]);
    expect(reasonsOf("key-text", "ab", { minLength: 3 })).toHaveLength(1);
  });
});

describe("the codes", () => {
  it("every currency and country code is a clean code: no empty entry, no fragment", () => {
    for (const code of CURRENCY_CODES) expect(code).toMatch(/^[A-Z]{3}$/);
    for (const code of COUNTRY_CODES) expect(code).toMatch(/^[A-Z]{2}$/);
    expect(CURRENCY_CODES.has("")).toBe(false);
    expect(CURRENCY_CODES.size).toBeGreaterThan(150);
    expect(COUNTRY_CODES.size).toBeGreaterThan(240);
    expect(CURRENCY_CODES.has("AED")).toBe(true);
    expect(CURRENCY_CODES.has("ZWG")).toBe(true);
    expect(COUNTRY_CODES.has("AD")).toBe(true);
    expect(COUNTRY_CODES.has("ZW")).toBe(true);
  });

  it("the minor units: 2 unless the code says otherwise, none for what is no money", () => {
    expect(minorUnitsOf("USD")).toBe(2);
    expect(minorUnitsOf("JPY")).toBe(0);
    expect(minorUnitsOf("VUV")).toBe(0);
    expect(minorUnitsOf("KWD")).toBe(3);
    expect(minorUnitsOf("CLF")).toBe(4);
    expect(minorUnitsOf("UYW")).toBe(4);
    expect(minorUnitsOf("XAU")).toBeUndefined();
    expect(minorUnitsOf("XXX")).toBeUndefined();
  });

  it("a path is written as people write it: a leading index keeps its bracket, a key its dot", () => {
    expect(pathOf([])).toBe("(root)");
    expect(pathOf(["jobs", 2, "url"])).toBe("jobs[2].url");
    expect(pathOf([0, "x"])).toBe("[0].x");
    expect(pathOf(["a", "b"])).toBe("a.b");
  });
});

describe("what a @Validate rule may return", () => {
  const checked = (result: unknown): ReturnType<typeof issuesOfValidate> => {
    @Validate<Probe>(() => result as never)
    class Probe {
      @Integer({ optional: true }) n?: number;
    }
    return issuesOfValidate(Probe, {});
  };

  it("nothing, true and an empty list pass; false, a message and an object fail", () => {
    expect(checked(undefined)).toEqual([]);
    expect(checked(true)).toEqual([]);
    expect(checked([])).toEqual([]);
    expect(checked(false)).toEqual([{ path: "(root)", reason: "validation failed" }]);
    expect(checked("too big")).toEqual([{ path: "(root)", reason: "too big" }]);
    expect(checked("")).toEqual([{ path: "(root)", reason: "validation failed" }]);
    expect(checked({ field: "n", reason: "n is wrong" })).toEqual([
      { path: "n", reason: "n is wrong" },
    ]);
    expect(checked({ reason: "no field" })).toEqual([{ path: "(root)", reason: "no field" }]);
  });

  it("an object with no usable reason, or a field that is no text, loses what is not usable", () => {
    expect(checked({ field: "n", reason: "" })).toEqual([
      { path: "n", reason: "validation failed" },
    ]);
    expect(checked({ field: "n", reason: 7 })).toEqual([
      { path: "n", reason: "validation failed" },
    ]);
    expect(checked({ field: 7, reason: "kept" })).toEqual([{ path: "(root)", reason: "kept" }]);
    expect(checked({ field: "n" })).toEqual([{ path: "(root)", reason: "validation failed" }]);
    expect(checked(null)).toEqual([{ path: "(root)", reason: "validation failed" }]);
    expect(checked(5)).toEqual([{ path: "(root)", reason: "validation failed" }]);
  });

  it("each entry of a list is its own issue, and one that is none is a failure of its own", () => {
    expect(
      checked([null, "m", 5, { field: "n", reason: "r" }, { other: 1 }, { reason: "" }, [1]]),
    ).toEqual([
      { path: "(root)", reason: "validation failed" },
      { path: "(root)", reason: "m" },
      { path: "(root)", reason: "validation failed" },
      { path: "n", reason: "r" },
      { path: "(root)", reason: "validation failed" },
      { path: "(root)", reason: "validation failed" },
      { path: "(root)", reason: "validation failed" },
    ]);
  });

  it("a rule that throws fails, the issue is the rule's, and its message is not told", () => {
    @Validate<Throws>(() => {
      throw new Error("secret detail");
    })
    class Throws {
      @Integer({ optional: true }) n?: number;
    }
    expect(issuesOfValidate(Throws, {})).toEqual([{ path: "(root)", reason: "validation failed" }]);
  });

  it("the issue is a custom one in the schema, at the field the rule names", () => {
    @Validate<Probe>(() => ({ field: "n", reason: "bad n" }))
    class Probe {
      @Integer({ optional: true }) n?: number;
    }
    const parsed = objectSchemaOf(Probe).safeParse({});
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]).toMatchObject({ code: "custom", path: ["n"], message: "bad n" });
  });
});

describe("the schema of a DTO", () => {
  class Item {
    @Text({ prompt: "what it is", example: "a pen" }) name!: string;
    @List(Text, { minItems: 2, maxItems: 3, prompt: "tags", optional: true }) tags?: string[];
    @Bool() flag!: boolean;
  }

  it("is built once per class, and the class is remembered by it", () => {
    const schema = objectSchemaOf(Item);
    expect(objectSchemaOf(Item)).toBe(schema);
    expect(schemaOf(Item)).toBe(schema);
    expect(dtoOf(schema)).toBe(Item);
    expect(dtoOf({})).toBeUndefined();
    expect(strictMatchOf([Item], { name: "a", flag: true })).toBe(Item);
  });

  it("tells the model the prompt, the example and the sizes of a list, and nothing it was not given", () => {
    const json = jsonSchemaOf(Item) as { properties: Record<string, Record<string, unknown>> };
    expect(json.properties.name).toMatchObject({ description: "what it is", examples: ["a pen"] });
    expect(json.properties.tags).toMatchObject({ minItems: 2, maxItems: 3, description: "tags" });
    expect(json.properties.flag).not.toHaveProperty("description");
    expect(json.properties.flag).not.toHaveProperty("examples");
  });

  it("a list refuses too few items and too many", () => {
    expect(issuesOfValidate(Item, { name: "a", flag: true, tags: ["x"] })).toHaveLength(1);
    expect(
      issuesOfValidate(Item, { name: "a", flag: true, tags: ["x", "y", "z", "w"] }),
    ).toHaveLength(1);
    expect(issuesOfValidate(Item, { name: "a", flag: true, tags: ["x", "y"] })).toEqual([]);
  });

  it("a field with no element holds anything, and a choice with no values holds nothing", () => {
    const loose = fieldsSchemaOf([
      { name: "any", kind: "list-of", optional: false, settings: {}, isPrivate: false },
      { name: "pick", kind: "one-of", optional: true, settings: {}, isPrivate: false },
    ] satisfies FieldSpec[]);
    expect(loose.safeParse({ any: [1, "a", null] }).success).toBe(true);
    expect(loose.safeParse({ any: [], pick: "Stryker was here" }).success).toBe(false);
    expect(loose.safeParse({ any: [], pick: "a" }).success).toBe(false);
  });

  it("a strict match is the first class that accepts the value with no field it does not declare", () => {
    class A {
      @Text() a!: string;
    }
    class B {
      @Text() b!: string;
    }
    expect(strictMatchOf([A, B], { b: "x" })).toBe(B);
    expect(strictMatchOf([A, B], { a: "x" })).toBe(A);
    expect(strictMatchOf([A, B], { a: "x", b: "y" })).toBeUndefined();
    expect(strictMatchOf([], { a: "x" })).toBeUndefined();
    // asked twice, the answer is the same one
    expect(strictMatchOf([A, B], { b: "x" })).toBe(B);
  });
});

const METADATA = METADATA_KEY;

describe("a reference cycle, from where it is found", () => {
  it("is the cycle alone, not the path that led to it", () => {
    class Root {
      @Nested(PingDto) ping!: PingDto;
    }
    expect(dtoCycleOf(Root)?.map((dto) => dto.name)).toEqual(["PingDto", "PongDto", "PingDto"]);
  });

  it("a class both of two fields hold is looked into once", () => {
    class Leaf {
      @Text() text!: string;
    }
    let reads = 0;
    const metadata = Reflect.get(Leaf, METADATA) as unknown;
    Object.defineProperty(Leaf, METADATA, {
      get() {
        reads += 1;
        return metadata;
      },
    });
    class Left {
      @Nested(Leaf) leaf!: Leaf;
    }
    class Right {
      @Nested(Leaf) leaf!: Leaf;
    }
    class Top {
      @Nested(Left) left!: Left;
      @Nested(Right) right!: Right;
    }
    expect(dtoCycleOf(Top)).toBeUndefined();
    expect(reads).toBe(1);
  });
});

describe("the declaration of a field", () => {
  it("a field says what it is: optional only when it was said, an element only for a list or a nested one", () => {
    class Shape {
      @Text({ optional: false }) required!: string;
      @Text({ optional: true }) maybe?: string;
      @Text() plain!: string;
      @List(Text) tags!: string[];
      @List(["a", "b"] as const) kinds!: ("a" | "b")[];
    }
    const [required, maybe, plain, tags, kinds] = fieldsOf(Shape);
    expect(required?.optional).toBe(false);
    expect(maybe?.optional).toBe(true);
    expect(plain?.optional).toBe(false);
    expect(Object.hasOwn(plain ?? {}, "element")).toBe(false);
    expect(tags?.element).toEqual({ kind: "scalar", scalar: "text" });
    expect(kinds?.element).toEqual({ kind: "enum", values: ["a", "b"] });
  });

  it("a decorated field keeps the value it starts with", () => {
    class Starts {
      @Integer() count = 5;
      @Text() word = "hi";
    }
    expect(new Starts()).toMatchObject({ count: 5, word: "hi" });
  });

  it("a field recorded with no decorator metadata is refused, with what to import", () => {
    const spec = {
      name: "x",
      kind: "text",
      optional: false,
      settings: {},
      isPrivate: false,
    } as const;
    expect(() => {
      recordField(undefined, spec);
    }).toThrow(ConfigError.Dto);
    expect(() => {
      recordField(undefined, spec);
    }).toThrow(
      'dto.no-metadata: field "x": decorator metadata is missing — import "@agboss/core/dto" before declaring DTOs',
    );
    expect(() => {
      recordCheck(undefined, () => true);
    }).toThrow(
      'dto.no-metadata: @Validate: decorator metadata is missing — import "@agboss/core/dto" before declaring DTOs',
    );
  });
});

describe("the registration of a class", () => {
  it("is done once: the class is built once, with no argument, and is a DTO after it", () => {
    const calls: number[] = [];
    class Counted {
      @Text() text = "a";
      constructor(...args: unknown[]) {
        calls.push(args.length);
      }
    }
    expect(isDtoClass(Counted)).toBe(false);
    registerDto(Counted);
    registerDto(Counted);
    expect(calls).toEqual([0]);
    expect(isDtoClass(Counted)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(Counted.prototype, DTO_PROTOTYPE)?.value).toBe(true);
    expect(isDtoClass(() => 1)).toBe(false);
    expect(isDtoClass("Counted")).toBe(false);
    expect(isDtoClass(undefined)).toBe(false);
    expect(
      isDtoClass(
        class Other {
          readonly kind = "other";
        },
      ),
    ).toBe(false);
  });

  it("refuses a field with no decorator, naming the class and the field", () => {
    class Bare {
      @Text() text!: string;
      loose = 1;
    }
    expect(() => registerDto(Bare)).toThrow(
      "dto.undecorated-field: Bare: every field needs a field decorator — loose",
    );
  });

  it("refuses a method and a private field, naming each", () => {
    class WithMethod {
      @Text() text!: string;
      shout(): string {
        return this.text.toUpperCase();
      }
    }
    expect(() => registerDto(WithMethod)).toThrow(
      "dto.not-plain-data: WithMethod: a DTO is plain data, without methods or private fields — shout",
    );
    class WithPrivate {
      // @ts-expect-error a private field is what the check refuses
      @Text() #secret = "";
      @Text() open = "";
      reveal(): string {
        return this.#secret;
      }
    }
    expect(() => registerDto(WithPrivate)).toThrow(/— reveal, #secret$/);
    class OnlyPrivate {
      // @ts-expect-error a private field is what the check refuses
      @Text() #secret = "";
      static read(of: OnlyPrivate): string {
        return of.#secret;
      }
    }
    expect(OnlyPrivate.read(new OnlyPrivate())).toBe("");
    expect(() => registerDto(OnlyPrivate)).toThrow(/— #secret$/);
  });
});

describe("hydration", () => {
  class Note {
    @Text() text!: string;
    @Text({ optional: true }) extra?: string;
  }

  it("a value of a DTO is its instance with its declared fields only, each a plain writable property, none that is absent", () => {
    const value = hydrated(Note, { text: "t", stray: 1 }) as Note;
    expect(value).toBeInstanceOf(Note);
    expect(Object.keys(value)).toEqual(["text"]);
    expect("extra" in value).toBe(false);
    expect(Object.getOwnPropertyDescriptor(value, "text")).toEqual({
      value: "t",
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it("a key that names the prototype is refused with the class and the reason", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const raw = JSON.parse(`{"text":"t","${key}":{"x":1}}`) as unknown;
      let thrown: unknown;
      try {
        hydrated(Note, raw);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ValidationError.DtoInvalid);
      expect(thrown).toMatchObject({
        dto: "Note",
        issues: [{ path: "(root)", reason: "a forbidden key" }],
      });
    }
  });

  it("an absent, null or plain value of a nested field is left as it is, a present one hydrated", () => {
    class Outer {
      @Nested(Note, { optional: true }) note?: Note;
      @List(Note, { optional: true }) notes?: Note[];
    }
    const none = hydrated(Outer, { note: null, notes: undefined }) as Record<string, unknown>;
    expect(none.note).toBeNull();
    expect(none.notes).toBeUndefined();
    const full = hydrated(Outer, { note: { text: "a" }, notes: [{ text: "b" }, "c"] }) as Outer;
    expect(full.note).toBeInstanceOf(Note);
    expect(full.notes?.[0]).toBeInstanceOf(Note);
    expect(full.notes?.[1]).toBe("c");
  });

  it("hydratedIfDto hydrates a DTO class and leaves another class's value alone", () => {
    registerDto(Note);
    const plain = { text: "t" };
    expect(hydratedIfDto(Note, plain)).toBeInstanceOf(Note);
    class NotADto {
      readonly kind = "not a dto";
    }
    expect(hydratedIfDto(NotADto, plain)).toBe(plain);
  });
});

describe("what a walk may go into", () => {
  class Note {
    @Text() text!: string;
  }
  registerDto(Note);

  it("a plain object, one with no prototype and a DTO instance — and not what only looks like one", () => {
    expect(isDtoOrPlainObject({})).toBe(true);
    expect(isDtoOrPlainObject(Object.create(null))).toBe(true);
    expect(isDtoOrPlainObject(Object.assign(new Note(), { text: "t" }))).toBe(true);
    class Sub extends Note {}
    expect(isDtoOrPlainObject(new Sub())).toBe(true);
    expect(
      isDtoOrPlainObject(
        new (class Other {
          readonly kind = "other";
        })(),
      ),
    ).toBe(false);
    expect(isDtoOrPlainObject([])).toBe(false);
    expect(isDtoOrPlainObject(null)).toBe(false);
    expect(isDtoOrPlainObject(undefined)).toBe(false);
    expect(isDtoOrPlainObject("text")).toBe(false);
    expect(isDtoOrPlainObject(3)).toBe(false);
    expect(isDtoOrPlainObject(() => 1)).toBe(false);
    expect(isDtoOrPlainObject(new Date())).toBe(false);
    // an own `constructor` never makes a value a DTO
    expect(
      isDtoOrPlainObject(
        Object.assign(
          new (class Other {
            readonly kind = "other";
          })(),
          { constructor: Note },
        ),
      ),
    ).toBe(false);
  });

  it("the leaves are not walked; everything else that is no array is", () => {
    for (const leaf of [
      new Date(),
      /x/,
      new Error("e"),
      new Map(),
      new Set(),
      new Uint8Array(2),
      Buffer.from("a"),
      new DataView(new ArrayBuffer(2)),
      new ArrayBuffer(2),
    ])
      expect(isWalkable(leaf)).toBe(false);
    for (const walkable of [
      {},
      Object.create(null),
      new Note(),
      new (class Other {
        readonly kind = "other";
      })(),
    ])
      expect(isWalkable(walkable)).toBe(true);
    expect(isWalkable([])).toBe(false);
    expect(isWalkable(null)).toBe(false);
    expect(isWalkable("text")).toBe(false);
    expect(isWalkable(undefined)).toBe(false);
  });

  it("a rebuilt copy has its original's prototype, unless that is a plain one", () => {
    const hydratedNote = Object.assign(new Note(), { text: "t" });
    expect(Object.getPrototypeOf(likeOriginal(hydratedNote, { text: "u" }))).toBe(Note.prototype);
    expect(Object.getPrototypeOf(likeOriginal({}, { a: 1 }))).toBe(Object.prototype);
    expect(Object.getPrototypeOf(likeOriginal(Object.create(null) as object, { a: 1 }))).toBe(
      Object.prototype,
    );
  });
});

describe("the redaction of a value", () => {
  class Contact {
    @Text({ sensitive: PiiAction.mask() }) emailAddress!: string;
    @Integer({ sensitive: PiiAction.mask(), optional: true }) pin?: number;
    @Text() city!: string;
  }
  class Book {
    @Nested(Contact) owner!: Contact;
    @List(Contact, { optional: true }) others?: Contact[];
    @Text({ optional: true }) note?: string;
  }
  const seen: [string, string][] = [];
  const spy: FieldMask = (_action, label, value) => {
    seen.push([label, value]);
    return `[${label}]`;
  };

  it("the label of a field is its name in kebab case", () => {
    expect(fieldLabelOf("userId")).toBe("user-id");
    expect(fieldLabelOf("address2Line")).toBe("address2-line");
    expect(fieldLabelOf("a_B")).toBe("a_b");
    expect(fieldLabelOf("ID")).toBe("id");
    expect(fieldLabelOf("emailAddress")).toBe("email-address");
  });

  it("people see a mask as its placeholder, and a masked part as the part hidden", () => {
    expect(displayMask(PiiAction.mask(), "author", "bob")).toBe("<author>");
    expect(displayMask(PiiAction.mask({ keepLast: 2 }), "phone", "0521234567")).toBe("•••• 67");
  });

  it("a sensitive field goes through the mask as text, a string as it is and a number written out", () => {
    seen.length = 0;
    const masked = maskedDtoValue(
      Contact,
      { emailAddress: "a@b.io", pin: 4242, city: "Haifa" },
      spy,
    );
    expect(masked).toEqual({ emailAddress: "[email-address]", pin: "[pin]", city: "Haifa" });
    expect(seen).toEqual([
      ["email-address", "a@b.io"],
      ["pin", "4242"],
    ]);
  });

  it("an absent or null sensitive value is left, and the mask is not asked", () => {
    seen.length = 0;
    expect(maskedDtoValue(Contact, { emailAddress: null, pin: undefined, city: "c" }, spy)).toEqual(
      {
        emailAddress: null,
        pin: undefined,
        city: "c",
      },
    );
    expect(seen).toEqual([]);
  });

  it("nested and listed DTOs are masked too; a key the DTO does not declare passes as it is", () => {
    const value = {
      owner: { emailAddress: "o@b.io", city: "x" },
      others: [{ emailAddress: "p@b.io", city: "y" }, "not a record"],
      note: "n",
      stray: { emailAddress: "z" },
    };
    expect(maskedDtoValue(Book, value, spy)).toEqual({
      owner: { emailAddress: "[email-address]", city: "x" },
      others: [{ emailAddress: "[email-address]", city: "y" }, "not a record"],
      note: "n",
      stray: { emailAddress: "z" },
    });
    expect(redactedDto(Book, value)).toMatchObject({ owner: { emailAddress: "<email-address>" } });
  });

  it("a value that is no record stays; a DTO named untouched stays wherever it is, even the root", () => {
    expect(maskedDtoValue(Book, "text", spy)).toBe("text");
    expect(maskedDtoValue(Book, null, spy)).toBeNull();
    const value = { owner: { emailAddress: "o@b.io", city: "x" }, note: "n" };
    expect(maskedDtoValue(Book, value, spy, Contact)).toEqual(value);
    expect(maskedDtoValue(Book, value, spy, Book)).toBe(value);
    expect(maskedDtoValue(Book, { owner: "nobody" }, spy)).toEqual({ owner: "nobody" });
  });

  it("a masked copy keeps the class of what it copies", () => {
    const hydratedContact = hydrated(Contact, { emailAddress: "a", city: "c" });
    registerDto(Contact);
    const masked = maskedDtoValue(Contact, hydratedContact, spy);
    expect(Object.getPrototypeOf(masked)).toBe(Contact.prototype);
  });

  it("the arguments of a tool are masked by its DTO's schema, and returned as they are for any other schema", () => {
    const args = { emailAddress: "a@b.io", city: "c" };
    expect(redactedArguments(objectSchemaOf(Contact), args)).toEqual({
      emailAddress: "<email-address>",
      city: "c",
    });
    expect(redactedArguments({}, args)).toBe(args);
  });

  it("whether a DTO holds a sensitive field: in itself, nested or listed, at any depth, and not otherwise", () => {
    class Plain {
      @Text() a!: string;
    }
    class Deep {
      @Nested(Plain) plain!: Plain;
      @List(Contact, { optional: true }) contacts?: Contact[];
    }
    class Deeper {
      @Nested(Plain) plain!: Plain;
      @Nested(Deep) deep!: Deep;
    }
    class OnlyNested {
      @Text() a!: string;
      @Nested(Deep) deep!: Deep;
    }
    expect(hasSensitiveFields(Contact)).toBe(true);
    expect(hasSensitiveFields(Plain)).toBe(false);
    expect(hasSensitiveFields(Deep)).toBe(true);
    expect(hasSensitiveFields(Deeper)).toBe(true);
    expect(hasSensitiveFields(OnlyNested)).toBe(true);
    class NothingBelow {
      @Nested(Plain) plain!: Plain;
      @List(Text) tags!: string[];
    }
    expect(hasSensitiveFields(NothingBelow)).toBe(false);
  });

  it("a DTO's value for a log is masked, and what is no object is nothing", () => {
    expect(maskDto(Contact, { emailAddress: "a", city: "c" })).toEqual({
      emailAddress: "<email-address>",
      city: "c",
    });
    expect(maskDto(Contact, "text" as never)).toEqual({});
  });

  it("masks a bigint by its digits and an object by its JSON when keeping part of a sensitive field", () => {
    class Account {
      @Text({ sensitive: PiiAction.mask({ keepLast: 4 }) })
      number!: string;
    }

    expect(redactedDto(Account, { number: 123456789n })).toEqual({ number: "•••• 6789" });
    expect(redactedDto(Account, { number: { code: 1234 } })).toEqual({ number: "•••• 234}" });
  });
});

describe("a DTO that names a time zone, a key and a date-time reads as the model is told", () => {
  it("each failure is one issue at the field", () => {
    class Booking {
      @TimeZone() zone!: string;
      @KeyText() key!: string;
      @IsoDateTime() at!: string;
      @DecimalString({ scale: 2 }) price!: string;
    }
    expect(
      issuesOfValidate(Booking, {
        zone: "Nowhere",
        key: "a b",
        at: "2026-10-01T09:00",
        price: "1.234",
      }),
    ).toEqual([
      { path: "zone", reason: "not an IANA time zone, e.g. Asia/Jerusalem" },
      {
        path: "key",
        reason: "it must use only the characters a-z, A-Z, 0-9, '.', '_', ':' and '-'",
      },
      {
        path: "at",
        reason:
          "dto.date-time-without-offset: a date-time needs an offset or Z, e.g. 2026-10-01T09:00:00+03:00",
      },
      { path: "price", reason: "not a decimal number with at most 2 digits after the point" },
    ]);
  });
});

/** A DTO class built from field specs, for shapes the decorators cannot say (a choice with no values, a list with no element). */
const dtoOfSpecs = (name: string, specs: readonly Partial<FieldSpec>[]) => {
  const metadata: DecoratorMetadataObject = Object.create(null) as DecoratorMetadataObject;
  const holder = {
    [name]: class {
      readonly kind = "held";
    },
  }[name] as new () => object;
  Object.defineProperty(holder, METADATA, { value: metadata });
  for (const spec of specs)
    recordField(metadata, {
      name: "x",
      kind: "text",
      optional: false,
      settings: {},
      isPrivate: false,
      ...spec,
    });
  return holder;
};

const addSpec = (dto: object, spec: Partial<FieldSpec>): void => {
  recordField(Reflect.get(dto, METADATA) as DecoratorMetadataObject, {
    name: "x",
    kind: "text",
    optional: false,
    settings: {},
    isPrivate: false,
    ...spec,
  });
};

describe("whether one value could be two classes", () => {
  const text = (name: string, more: Partial<FieldSpec> = {}) => ({
    name,
    kind: "text" as const,
    ...more,
  });

  it("it could not when a class requires a field the other does not know", () => {
    const a = dtoOfSpecs("A", [text("a")]);
    const b = dtoOfSpecs("B", [text("b")]);
    expect(canBeBoth(a, b)).toBe(false);
    expect(canBeBoth(b, a)).toBe(false);
    expect(canBeBoth(a, dtoOfSpecs("A2", [text("a")]))).toBe(true);
  });

  it("an optional field, or one with a default, is not required", () => {
    const optional = dtoOfSpecs("O", [text("o", { optional: true })]);
    const defaulted = dtoOfSpecs("D", [text("d", { settings: { default: "x" } })]);
    const empty = dtoOfSpecs("E", []);
    const required = dtoOfSpecs("R", [text("r")]);
    expect(canBeBoth(optional, required)).toBe(false);
    expect(canBeBoth(optional, empty)).toBe(true);
    expect(canBeBoth(defaulted, empty)).toBe(true);
    expect(canBeBoth(defaulted, optional)).toBe(true);
    expect(canBeBoth(required, empty)).toBe(false);
    expect(canBeBoth(empty, required)).toBe(false);
  });

  it("a field both declare must be able to hold one value: one kind, a value in common, the same class", () => {
    const of = (kind: FieldSpec["kind"], more: Partial<FieldSpec> = {}) =>
      dtoOfSpecs("F", [{ name: "x", kind, ...more }]);
    expect(canBeBoth(of("text"), of("integer"))).toBe(false);
    expect(canBeBoth(of("text"), of("text"))).toBe(true);
    const choice = (...values: string[]) => of("one-of", { settings: { values } });
    expect(canBeBoth(choice("a", "b"), choice("b", "c"))).toBe(true);
    expect(canBeBoth(choice("a", "b"), choice("c"))).toBe(false);
    expect(canBeBoth(choice("a"), choice("a", "b"))).toBe(true);
    expect(canBeBoth(choice("a", "b"), choice("a"))).toBe(true);
    expect(canBeBoth(of("one-of"), of("one-of"))).toBe(false);
    expect(canBeBoth(of("one-of"), choice("a"))).toBe(false);
    expect(canBeBoth(choice("a"), of("one-of"))).toBe(false);
    class Left {
      @Text() l!: string;
    }
    class Right {
      @Text() r!: string;
    }
    const list = (element?: FieldSpec["element"]) =>
      of("list-of", element === undefined ? {} : { element });
    const dto = (target: typeof Left | typeof Right) => list({ kind: "dto", dto: target });
    expect(canBeBoth(dto(Left), dto(Left))).toBe(true);
    expect(canBeBoth(dto(Left), dto(Right))).toBe(false);
    expect(canBeBoth(list(), list())).toBe(true);
    expect(canBeBoth(list(), dto(Left))).toBe(false);
    expect(canBeBoth(dto(Left), list())).toBe(false);
    const scalar = (name: "text" | "integer") => list({ kind: "scalar", scalar: name });
    expect(canBeBoth(scalar("text"), scalar("text"))).toBe(true);
    expect(canBeBoth(scalar("text"), scalar("integer"))).toBe(false);
    expect(canBeBoth(scalar("text"), dto(Left))).toBe(false);
    expect(canBeBoth(dto(Left), scalar("text"))).toBe(false);
    const values = (...v: string[]) => list({ kind: "enum", values: v });
    expect(canBeBoth(values("a", "b"), values("b"))).toBe(true);
    expect(canBeBoth(values("a"), values("b"))).toBe(false);
    expect(canBeBoth(values("a"), scalar("text"))).toBe(false);
    expect(canBeBoth(scalar("text"), values("a"))).toBe(false);
  });

  it("one field that cannot hold the same value separates two classes whatever the others say", () => {
    const a = dtoOfSpecs("A", [text("a"), text("b")]);
    const b = dtoOfSpecs("B", [text("a"), { name: "b", kind: "integer" }]);
    const c = dtoOfSpecs("C", [text("a"), text("b")]);
    expect(canBeBoth(a, b)).toBe(false);
    expect(canBeBoth(a, c)).toBe(true);
    // a field only one of them declares, optional, is no conflict
    const d = dtoOfSpecs("D", [text("a"), text("extra", { optional: true })]);
    const e = dtoOfSpecs("E", [text("a")]);
    expect(canBeBoth(d, e)).toBe(true);
    expect(canBeBoth(e, d)).toBe(true);
  });

  it("the first pair of a list that could be both, in order; none when each is told apart", () => {
    const a = dtoOfSpecs("A", [text("a")]);
    const b = dtoOfSpecs("B", [text("b")]);
    const b2 = dtoOfSpecs("B2", [text("b")]);
    const b3 = dtoOfSpecs("B3", [text("b")]);
    expect(ambiguousPairOf([a, b])).toBeUndefined();
    expect(ambiguousPairOf([])).toBeUndefined();
    expect(ambiguousPairOf([a, b, b2, b3])).toEqual([b, b2]);
    expect(ambiguousPairOf([b, a, b3])).toEqual([b, b3]);
  });
});

describe("a file in a DTO", () => {
  it("a file made of bytes names its digest, size and bytes; a file by reference its url; the name only when given", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(FileDto.fromBytes(bytes, { mediaType: "application/pdf" })).toEqual({
      mediaType: "application/pdf",
      sha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
      sizeBytes: 3,
      inline: "AQID",
    });
    const named = FileDto.fromBytes(bytes, { mediaType: "application/pdf", filename: "a.pdf" });
    expect(named.filename).toBe("a.pdf");
    expect(Object.hasOwn(FileDto.fromBytes(bytes, { mediaType: "text/plain" }), "filename")).toBe(
      false,
    );
    expect(
      Object.hasOwn(FileDto.fromUrl("https://x.io/a", { mediaType: "image/png" }), "filename"),
    ).toBe(false);
    expect(FileDto.fromUrl("https://x.io/a", { mediaType: "image/png" })).toEqual({
      mediaType: "image/png",
      url: "https://x.io/a",
    });
    expect(
      FileDto.fromUrl("https://x.io/a", { mediaType: "image/png", filename: "a.png" }).filename,
    ).toBe("a.png");
  });

  it("@File is a nested file, optional only when it says so", () => {
    class Holder {
      @File() required!: FileDto;
      @File({ optional: true }) maybe?: FileDto;
      @File({ prompt: "the photo" }) described!: FileDto;
    }
    const [required, maybe, described] = fieldsOf(Holder);
    expect(required).toMatchObject({ kind: "nested", optional: false, element: { dto: FileDto } });
    expect(maybe).toMatchObject({ kind: "nested", optional: true, element: { dto: FileDto } });
    expect(described?.settings.prompt).toBe("the photo");
    expect(described?.optional).toBe(false);
  });

  it("the fields that hold files, at the top, below, and at any depth; a cycle is walked once", () => {
    class Photo extends FileDto {}
    class Inner {
      @File() file!: FileDto;
      @List(FileDto) more!: FileDto[];
    }
    class Outer {
      @Nested(Inner) inner!: Inner;
      @List(Inner) inners!: Inner[];
      @File() top!: FileDto;
      @Text() plain!: string;
      @File({ optional: true }) subclassed?: Photo;
    }
    class Bare {
      @Text() plain!: string;
    }
    expect(fileFieldsOf(Outer)).toEqual([
      { name: "top", isList: false, isOptional: false },
      { name: "subclassed", isList: false, isOptional: true },
    ]);
    expect(fileFieldsOf(Inner)).toEqual([
      { name: "file", isList: false, isOptional: false },
      { name: "more", isList: true, isOptional: false },
    ]);
    expect(nestedFileFieldsOf(Outer)).toEqual([
      "inner.file",
      "inner.more[]",
      "inners[].file",
      "inners[].more[]",
    ]);
    expect(nestedFileFieldsOf(Bare)).toEqual([]);
    expect(hasFileAtAnyDepth(Outer)).toBe(true);
    expect(hasFileAtAnyDepth(Inner)).toBe(true);
    expect(hasFileAtAnyDepth(FileDto)).toBe(true);
    expect(hasFileAtAnyDepth(Photo)).toBe(true);
    expect(hasFileAtAnyDepth(Bare)).toBe(false);

    const nested = (target: DtoClass): Partial<FieldSpec> => ({
      kind: "nested",
      element: { kind: "dto", dto: target },
    });
    const ping = dtoOfSpecs("Ping", []);
    const pong = dtoOfSpecs("Pong", [{ name: "ping", ...nested(ping) }]);
    addSpec(ping, { name: "pong", ...nested(pong) });
    expect(hasFileAtAnyDepth(ping)).toBe(false);
    expect(nestedFileFieldsOf(ping)).toEqual([]);
    const loop = dtoOfSpecs("Loop", [{ name: "file", ...nested(FileDto) }]);
    addSpec(loop, { name: "me", ...nested(loop) });
    const entry = dtoOfSpecs("Entry", [{ name: "loop", ...nested(loop) }]);
    expect(hasFileAtAnyDepth(loop)).toBe(true);
    expect(nestedFileFieldsOf(entry)).toEqual(["loop.file"]);
  });

  it("a start's input class is the class it is, and none for a map of fields", () => {
    class Input {
      @Text() text!: string;
    }
    expect(inputClassOf(Input)).toBe(Input);
    expect(inputClassOf({ a: Input })).toBeUndefined();
  });

  it("the text a run finishes with starts empty", () => {
    expect(new WorkflowFinishTextDto().text).toBe("");
  });
});

describe("what the first build of a schema does, seen by the test that builds it", () => {
  it("a list's lower and upper bound, the prompt and the example of a field, kept in the schema", () => {
    class Fresh {
      @Text({ prompt: "p", example: "e" }) both!: string;
      @Text({ example: "only" }) example!: string;
      @Text() none!: string;
      @List(Text, { minItems: 2 }) lower!: string[];
      @List(Text, { maxItems: 1 }) upper!: string[];
    }
    const schema = objectSchemaOf(Fresh);
    if (!(schema instanceof z.ZodObject)) throw new Error("a DTO's schema is an object");
    const shape = { shape: schema.shape as Record<string, z.ZodType> };
    expect(shape.shape.both?.meta()).toEqual({ description: "p", examples: ["e"] });
    expect(shape.shape.example?.meta()).toStrictEqual({ examples: ["only"] });
    expect(shape.shape.none?.meta()).toBeUndefined();
    const ok = { both: "a", example: "b", none: "c" };
    expect(issuesOfValidate(Fresh, { ...ok, lower: ["x"], upper: [] })).toHaveLength(1);
    expect(issuesOfValidate(Fresh, { ...ok, lower: ["x", "y"], upper: [] })).toEqual([]);
    expect(
      issuesOfValidate(Fresh, { ...ok, lower: ["x", "y", "z"], upper: ["a", "b"] }),
    ).toHaveLength(1);
  });

  it("a strict schema is built once per class", () => {
    class One {
      @Text() one!: string;
    }
    const spy = vi.spyOn(z.ZodObject.prototype, "strict");
    try {
      expect(strictMatchOf([One], { one: "a" })).toBe(One);
      expect(strictMatchOf([One], { one: "b" })).toBe(One);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a check's issue is a custom one, whether it names a field or a key's rule", () => {
    class Keyed {
      @KeyText() key!: string;
    }
    const parsed = objectSchemaOf(Keyed).safeParse({ key: "" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues.map((issue) => issue.code)).toEqual(["custom"]);
    const syntax = objectSchemaOf(Keyed).safeParse({ key: "a b" });
    if (!syntax.success) expect(syntax.error.issues.map((issue) => issue.code)).toEqual(["custom"]);
    else throw new Error("expected a failure");
  });

  it("a date-time that is no string says it is no date-time, though its text looks like a local one", () => {
    const lookalike = { toString: () => "2026-10-01T09:00" };
    expect(reasonsOf("date-time", lookalike)).toEqual([
      "not an ISO 8601 date-time, e.g. 2026-10-01T09:00:00+03:00",
    ]);
  });

  it("every undecorated field is named, in order", () => {
    class Two {
      @Text() ok!: string;
      first = 1;
      second = 2;
    }
    expect(() => registerDto(Two)).toThrow(/— first, second$/);
  });
});
