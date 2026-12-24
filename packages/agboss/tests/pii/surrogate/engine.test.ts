/**
 * #885 — the surrogates of one trace: tokens, placeholders and `{ sensitive }` fields of a masked history
 * become synthetic values that pass the DTOs' checks, one token one surrogate everywhere, and no raw or
 * masked text is left; an engine that cannot make a valid value fails closed, naming the field only.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import {
  Bool,
  CountryCode,
  Enum,
  Email,
  Float,
  Integer,
  List,
  Nested,
  PhoneNumber,
  Text,
  validate,
} from "../../../src/dto/index.js";
import { maskedDtoValue } from "../../../src/dto/redact.js";
import { PiiAction } from "../../../src/pii/actions.js";
import { tokenFieldMask } from "../../../src/pii/field-masks.js";
import { isLuhnValid } from "../../../src/pii/detectors/validators.js";
import { createSurrogates } from "../../../src/pii/surrogate/index.js";

class Customer {
  @Email({ sensitive: PiiAction.tokenize() })
  email!: string;

  @PhoneNumber({ sensitive: PiiAction.tokenize() })
  phone!: string;

  @Integer({ min: 18, max: 99, sensitive: PiiAction.tokenize() })
  age!: number;

  @Float({ min: 0, max: 1, sensitive: PiiAction.tokenize() })
  score!: number;

  @Enum(["gold", "silver", "bronze"], { sensitive: PiiAction.tokenize() })
  tier!: "gold" | "silver" | "bronze";

  @Text({ pattern: /^[A-Z]{2}-\d{4}$/, sensitive: PiiAction.tokenize() })
  code!: string;

  @Text({ sensitive: PiiAction.mask({ keepLast: 4 }) })
  cardNumber!: string;

  @Text({ sensitive: PiiAction.mask() })
  nickname!: string;

  @CountryCode({ sensitive: PiiAction.tokenize() })
  country!: string;

  @Text()
  note!: string;
}

class Order {
  @Text()
  id!: string;

  @Nested(Customer)
  customer!: Customer;

  @List(Customer)
  others!: Customer[];
}

const RAW = {
  email: "Anna.Raw@Private.example",
  phone: "+4915112345678",
  age: 41,
  score: 0.73,
  tier: "gold",
  code: "QX-9921",
  cardNumber: "4111111111111111",
  nickname: "annie-the-raw",
  country: "DE",
  note: "call <email:aa11bb> back",
};

const options = { salt: "salt", tenantId: "acme", traceId: "ex-1" } as const;

/** What the history keeps: the raw value through the sensitive fields' actions. */
const maskedOf = (value: unknown, dto: new () => object): unknown =>
  maskedDtoValue(dto, value, tokenFieldMask("key", {}).mask);

describe("#885: text", () => {
  it("one token is one surrogate everywhere; the kinds are recorded", () => {
    const surrogates = createSurrogates(options);
    const first = surrogates.text("write to <email:7f3a91>, cc <email:7f3a91> and <email:0000ab>");
    const [one, two, three] = first.match(/user-[0-9a-f]{6}@example\.invalid/g) ?? [];
    expect(one).toBe(two);
    expect(three).not.toBe(one);
    expect(first).not.toContain("<");
    expect(surrogates.synthesizedPiiKinds()).toEqual(["email"]);
  });

  it("is the same in another engine of the same salt and tenant, another for another tenant or salt", () => {
    const text = (extra: object = {}): string =>
      createSurrogates({ ...options, ...extra }).text("<card-number:abcdef>");
    expect(text()).toBe(text({ traceId: "ex-2" }));
    expect(text()).not.toBe(text({ tenantId: "other" }));
    expect(text()).not.toBe(text({ salt: "other" }));
    expect(isLuhnValid(text())).toBe(true);
  });

  it("hashless placeholders are numbered in the trace; other angle brackets stay", () => {
    const surrogates = createSurrogates(options);
    const text = surrogates.text("<email> then <email>, <b>bold</b>, <unknown-kind>");
    const addresses = text.match(/user-[0-9a-f]{6}@example\.invalid/g) ?? [];
    expect(addresses).toHaveLength(2);
    expect(addresses[0]).not.toBe(addresses[1]);
    expect(text).toContain("<b>bold</b>, <unknown-kind>");
    const again = createSurrogates(options).text(
      "<email> then <email>, <b>bold</b>, <unknown-kind>",
    );
    expect(again).toBe(text);
    expect(createSurrogates({ ...options, traceId: "ex-2" }).text("<email>")).not.toBe(
      createSurrogates(options).text("<email>"),
    );
  });

  it("a keyed token of a label that is no PII kind gets a labelled surrogate", () => {
    const text = createSurrogates(options).text("id <user-id:abcdef>");
    expect(text).toMatch(/^id user-id-[0-9a-f]{8}$/);
  });

  it("a token and a placeholder of a field whose name has an underscore are replaced too", () => {
    const text = createSurrogates({ ...options, labels: ["national_id"] }).text(
      "<national_id:aa11bb> and <national_id>",
    );
    expect(text).toMatch(/^national_id-[0-9a-f]{8} and national_id-[0-9a-f]{8}$/);
  });

  it("the labels a project names are placeholders too", () => {
    const text = createSurrogates({ ...options, labels: ["nickname"] }).text("hi <nickname>");
    expect(text).toMatch(/^hi nickname-[0-9a-f]{8}$/);
  });
});

describe("#885: DTO fields", () => {
  const order = { id: "o-1", customer: RAW, others: [RAW, { ...RAW, age: 60 }] };

  it("a masked history becomes a value the DTO accepts, with no raw or masked text", () => {
    const masked = maskedOf(order, Order);
    const made = createSurrogates(options).value(masked, Order);
    expect(() => validate(Order, made)).not.toThrow();
    const json = JSON.stringify(made);
    for (const secret of [
      "Anna.Raw",
      "+4915112345678",
      "annie-the-raw",
      "QX-9921",
      "4111111111111111",
    ])
      expect(json).not.toContain(secret);
    expect(json).not.toMatch(/<[a-z-]+(:[0-9a-f]+)?>/);
    expect(json).not.toContain("••••");
    expect(JSON.stringify(masked)).toContain("<email:");
  });

  it("the same token is the same value in every place: turns, lists, nested", () => {
    const made = createSurrogates(options).value(maskedOf(order, Order), Order) as {
      customer: Customer;
      others: Customer[];
    };
    // a hashless placeholder (the nickname) is the next anonymous value: every other field is the token's
    const withoutNickname = (customer: object | undefined): object =>
      Object.fromEntries(Object.entries(customer ?? {}).filter(([key]) => key !== "nickname"));
    expect(made.others[0]).toBeDefined();
    expect(withoutNickname(made.others[0])).toEqual(withoutNickname(made.customer));
    expect(made.others[1]?.age).not.toBe(made.customer.age);
    expect(made.customer.note).not.toContain("<email");
  });

  it("a keyed token in free text and the same value's token in an @Email field are one surrogate", () => {
    const masked = maskedOf({ ...RAW }, Customer) as { email: string };
    const hash = /^<email:([0-9a-f]+)>$/.exec(masked.email)?.[1] ?? "";
    const surrogates = createSurrogates(options);
    const field = (surrogates.value(masked, Customer) as Customer).email;
    expect(surrogates.text(`<email:${hash}>`)).toBe(field);
  });

  it("a partial mask keeps what it showed: the last four of the card, Luhn holding", () => {
    const made = createSurrogates(options).value(maskedOf(RAW, Customer), Customer) as Customer;
    expect(made.cardNumber).toHaveLength(16);
    expect(made.cardNumber.endsWith("1111")).toBe(true);
    expect(isLuhnValid(made.cardNumber)).toBe(true);
  });

  it("a hashless field placeholder is the next anonymous value of the trace", () => {
    const surrogates = createSurrogates(options);
    const list = surrogates.value(
      maskedOf({ id: "x", customer: RAW, others: [RAW] }, Order),
      Order,
    ) as Order;
    expect(list.customer.nickname).not.toBe(list.others[0]?.nickname);
    expect(list.customer.nickname).toMatch(/^nickname-[0-9a-f]{8}$/);
  });

  it("a value that was never masked is replaced, never kept or hashed", () => {
    const made = createSurrogates(options).value(
      { ...RAW, email: "raw@private.example", age: 41 },
      Customer,
    ) as Customer;
    expect(made.email).not.toBe("raw@private.example");
    expect(made.age).not.toBe(41);
    expect(() => validate(Customer, made)).not.toThrow();
    // the raw email is not an input of anything: two raws give the same surrogate only by position
    const other = createSurrogates(options).value(
      { ...RAW, email: "someone@else.example" },
      Customer,
    ) as Customer;
    expect(other.email).toBe(made.email);
  });

  it("numbers stay in their bounds, for any token", () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom(
            "0",
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "9",
            "a",
            "b",
            "c",
            "d",
            "e",
            "f",
          ),
          minLength: 6,
          maxLength: 64,
        }),
        (hash) => {
          const made = createSurrogates(options).value(
            { age: `<age:${hash}>`, score: `<score:${hash}>`, tier: `<tier:${hash}>` },
            Customer,
          ) as Customer;
          expect(Number.isInteger(made.age) && made.age >= 18 && made.age <= 99).toBe(true);
          expect(made.score >= 0 && made.score <= 1).toBe(true);
          expect(["gold", "silver", "bronze"]).toContain(made.tier);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a flag field gets a boolean", () => {
    class Consent {
      @Bool({ sensitive: PiiAction.tokenize() })
      agreed!: boolean;
    }
    const made = createSurrogates(options).value({ agreed: "<agreed:abcdef>" }, Consent) as Consent;
    expect(typeof made.agreed).toBe("boolean");
  });

  it("records the kinds it made, sorted", () => {
    const surrogates = createSurrogates(options);
    surrogates.value(maskedOf(RAW, Customer), Customer);
    expect(surrogates.synthesizedPiiKinds()).toEqual(
      [
        "age",
        "card-number",
        "code",
        "country",
        "email",
        "nickname",
        "phone",
        "score",
        "tier",
      ].sort(),
    );
  });

  it("no kind is recorded when nothing was masked", () => {
    const surrogates = createSurrogates(options);
    expect(surrogates.value({ id: "o-1", note: "plain" })).toEqual({ id: "o-1", note: "plain" });
    expect(surrogates.synthesizedPiiKinds()).toEqual([]);
  });
});

describe("#885: patterns the subset does not cover", () => {
  class Handle {
    @Text({ pattern: /^(?=.*\d)[a-z0-9]{6}$/, sensitive: PiiAction.tokenize() })
    handle!: string;
  }
  class HandleWithExample {
    @Text({ pattern: /^(?=.*\d)[a-z0-9]{6}$/, example: "abc123", sensitive: PiiAction.tokenize() })
    handle!: string;
  }

  it("fails closed with the code, naming the DTO and the field and no value", () => {
    const run = (): unknown =>
      createSurrogates(options).value({ handle: "<handle:abcdef>" }, Handle);
    expect(run).toThrow(ConfigError.EvalCase);
    expect(run).toThrow(/^\[eval\.surrogate-pattern-unsupported\] Handle\.handle: /);
    try {
      run();
    } catch (error) {
      expect((error as Error).message).not.toContain("abcdef");
    }
  });

  it("the field's example is the way out", () => {
    const made = createSurrogates(options).value({ handle: "<handle:abcdef>" }, HandleWithExample);
    expect(made).toEqual({ handle: "abc123" });
  });

  it("so is a generator of the project, checked like any value", () => {
    const generators = { "Handle.handle": () => "zzz999" };
    expect(
      createSurrogates({ ...options, generators }).value({ handle: "<handle:abcdef>" }, Handle),
    ).toEqual({
      handle: "zzz999",
    });
    const bad = { "Handle.handle": () => "no" };
    expect(() =>
      createSurrogates({ ...options, generators: bad }).value(
        { handle: "<handle:abcdef>" },
        Handle,
      ),
    ).toThrow(/\[eval\.surrogate-field-unsupported\] Handle\.handle/);
  });

  it("a pattern whose length cannot be met fails closed", () => {
    class Short {
      @Text({ pattern: /^\d{2}$/, minLength: 8, sensitive: PiiAction.tokenize() })
      value!: string;
    }
    expect(() => createSurrogates(options).value({ value: "<value:abcdef>" }, Short)).toThrow(
      /\[eval\.surrogate-pattern-unsupported\] Short\.value/,
    );
  });

  it("a sensitive list or nested field has no one value and fails closed", () => {
    class Listed {
      @List(Text, { sensitive: PiiAction.mask() })
      tags!: string[];
    }
    expect(() => createSurrogates(options).value({ tags: "<tags>" }, Listed)).toThrow(
      /\[eval\.surrogate-field-unsupported\] Listed\.tags/,
    );
  });
});
