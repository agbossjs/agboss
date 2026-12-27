/**
 * #1689 AC5: the corners of the summary — what the digest covers (canonical JSON), what a summary says of its field's items,
 * a cycle and a diamond in a live value, a value that is no DTO, which classes a record's walk takes, and the tenant a digest made
 * at an observer's call is bound to.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Enum, Float, List, Nested, Text } from "../../src/dto/index.js";
import { DTO_PROTOTYPE, fieldsOf } from "../../src/dto/metadata.js";
import { displayMask, maskedDtoValue } from "../../src/dto/redact.js";
import { MAX_OBJECTS, Reading } from "../../src/dto/observer-reading.js";
import { hasSummaryFields, summarisedForObservers } from "../../src/dto/summary.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { canonicalJsonOf, summaryOf, type SummaryScope } from "../../src/dto/summary-value.js";
import { PiiAction } from "../../src/index.js";
import { maskedOwnOf } from "../../src/flow/runtime/child-own.js";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";
import { maskedSensitiveValue } from "../../src/pii/sensitive-parts.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { NO_OBSERVABILITY_MASK } from "../../src/pii/no-observability-mask.js";
import { observerScopeOf } from "../../src/pii/observed-value.js";
import { inTenant } from "../../src/flow/context/tenant-scope.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { inTenantFrame } from "../helpers/frame.js";
import { addField } from "./fixtures-cycles.js";

const KEY = purposeKeyOf("corner-root", PiiKeyPurpose.FieldSummary);
const scopeOf = (tenantId: string, key: Buffer | undefined = KEY): SummaryScope => ({
  key,
  tenantId,
});
const hmacOf = (value: unknown, tenantId: string): string =>
  createHmac("sha256", KEY)
    .update(`agboss:summary:v1\0${tenantId}\0${canonicalJsonOf(value)}`)
    .digest("hex");

enum Status {
  Draft = "draft",
  Paid = "paid",
}

class Line {
  @Text({ prompt: "p", sensitive: PiiAction.mask(), optional: true })
  account?: string;

  @Float({ prompt: "p" })
  amount!: number;
}

class Sheet {
  @List(Status, { prompt: "p", observability: "summary" })
  history!: Status[];

  @List(Float, { prompt: "p", observability: "summary" })
  prices!: number[];

  @Text({ prompt: "p", observability: "summary" })
  body!: string;

  @Nested(Line, { prompt: "p", observability: "summary" })
  main!: Line;

  @List(Line, { prompt: "p", observability: "summary" })
  lines!: Line[];
}

const fieldOf = (dto: new () => object, name: string) => {
  const field = fieldsOf(dto).find((one) => one.name === name);
  if (field === undefined) throw new Error(name);
  return field;
};
const marked = <T extends object>(dto: new () => T, value: object): T => {
  Object.defineProperty(dto.prototype, DTO_PROTOTYPE, { value: true, configurable: true });
  return Object.assign(Object.create(dto.prototype) as T, value);
};

describe("#1689 AC5: the canonical JSON a digest covers", () => {
  it("scalars are themselves, undefined is null, keys are in code-unit order at every depth", () => {
    expect(canonicalJsonOf(5)).toBe("5");
    expect(canonicalJsonOf("x")).toBe('"x"');
    expect(canonicalJsonOf(null)).toBe("null");
    expect(canonicalJsonOf(true)).toBe("true");
    expect(canonicalJsonOf(undefined)).toBe("null");
    expect(canonicalJsonOf({ é: 1, z: 2, a: 3, B: 4, "10": 5, "9": 6 })).toBe(
      '{"9":6,"10":5,"B":4,"a":3,"z":2,"é":1}',
    );
    expect(canonicalJsonOf([{ b: 1, a: [{ d: 1, c: 2 }] }])).toBe('[{"a":[{"c":2,"d":1}],"b":1}]');
  });
});

describe("#1689 AC5: what a summary says of its field", () => {
  const scope = scopeOf("acme");

  it("a list names the kind of its items: a DTO's name, a scalar's kind, 'enum' for an enum's values", () => {
    expect(summaryOf(fieldOf(Sheet, "lines"), [], scope).itemType).toBe("Line");
    expect(summaryOf(fieldOf(Sheet, "prices"), [], scope).itemType).toBe("decimal");
    expect(summaryOf(fieldOf(Sheet, "history"), [], scope).itemType).toBe("enum");
  });

  it("a text has no item type and no count — not even as undefined keys; a nested value is an object", () => {
    const text = summaryOf(fieldOf(Sheet, "body"), "hello", scope);
    const object = summaryOf(fieldOf(Sheet, "main"), { amount: 1 }, scope);

    expect(Object.keys(text).sort()).toEqual(["$summary", "bytes", "hmac"]);
    expect(text).toMatchObject({ $summary: "text", bytes: 7, hmac: hmacOf("hello", "acme") });
    expect(object).toMatchObject({ $summary: "object", itemType: "Line" });
    expect(
      Object.keys(summaryOf(fieldOf(Sheet, "body"), "x", { key: undefined, tenantId: "a" })).sort(),
    ).toEqual(["$summary", "bytes"]);
  });
});

describe("#1689 AC5: which DTOs have a summary field", () => {
  class Cyclic {
    @Text({ prompt: "p" })
    name!: string;
  }
  addField(Cyclic, "children", List(Cyclic, { optional: true }));

  class Far {
    @Text({ prompt: "p", observability: "summary" })
    heavy!: string;
  }
  class Near {
    @Nested(Far)
    far!: Far;
  }
  addField(Far, "back", Nested(Near, { optional: true }));

  it("a cycle with no summary field below it has none, and ends; one with a summary field has", () => {
    expect(hasSummaryFields(Cyclic)).toBe(false);
    expect(hasSummaryFields(Near)).toBe(true);
    expect(hasSummaryFields(Far)).toBe(true);
    expect(hasSummaryFields(Line)).toBe(false);
  });
});

describe("#1689 AC5: a live value is walked once and left whole where it is no DTO", () => {
  const scope = scopeOf("acme");

  it("a primitive and null pass through unchanged even when the reading budget is exhausted", () => {
    const reading = new Reading();
    for (let index = 0; index < MAX_OBJECTS; index += 1) reading.of({}, () => index);
    expect(reading.of({}, () => "over")).toBe(MASK_FAILED);

    expect(summarisedForObservers("hello", scope, reading)).toBe("hello");
    expect(summarisedForObservers(null, scope, reading)).toBeNull();
    expect(summarisedForObservers(42, scope, reading)).toBe(42);
  });

  it("a value that is no DTO and no plain object comes back as itself, not as a copy", () => {
    class Plain {
      x = 1;
    }
    const instance = new Plain();
    const holder = { instance, when: new Date(0), map: new Map([[1, 2]]) };

    const shown = summarisedForObservers(holder, scope) as typeof holder;

    expect(shown.instance).toBe(instance);
    expect(shown.when).toBe(holder.when);
    expect(shown.map).toBe(holder.map);
  });

  it("an object with no prototype is walked and kept, its prototype none", () => {
    const bare = Object.assign(Object.create(null) as object, { a: 1, nested: { b: [2] } });

    const shown = summarisedForObservers({ bare }, scope) as { bare: Record<string, unknown> };

    expect(shown.bare).toEqual({ a: 1, nested: { b: [2] } });
  });

  it("a cycle through an array, and one through an object, end; a value held twice is summarised both times", () => {
    const loop: unknown[] = [1];
    loop.push(loop);
    const self: Record<string, unknown> = { name: "n" };
    self.self = self;
    const sheet = marked(Sheet, { body: "x".repeat(50), history: [], prices: [], lines: [] });

    const shown = summarisedForObservers({ loop, self, first: sheet, second: sheet }, scope) as {
      loop: unknown[];
      self: { self: unknown };
      first: { body: { $summary: string } };
      second: { body: { $summary: string } };
    };

    // never the live value itself: its heavy fields would be shown whole below the place it repeats
    expect(shown.loop[1]).toBe("[Circular]");
    expect(shown.self.self).toBe("[Circular]");
    expect(shown.first.body.$summary).toBe("text");
    expect(shown.second.body.$summary).toBe("text");
    // a plain object holding a DTO, held twice
    const wrapper = { inner: sheet };
    const wrapped = summarisedForObservers({ a: wrapper, b: wrapper }, scope) as {
      a: { inner: { body: { $summary: string } } };
      b: { inner: { body: { $summary: string } } };
    };
    expect(wrapped.a.inner.body.$summary).toBe("text");
    expect(wrapped.b.inner.body.$summary).toBe("text");
    // and an array held twice
    const shared = [sheet];
    const twice = summarisedForObservers([shared, shared], scope) as {
      body: { $summary: string };
    }[][];
    expect(twice[0]?.[0]?.body.$summary).toBe("text");
    expect(twice[1]?.[0]?.body.$summary).toBe("text");
  });
});

describe("#1689 AC5: the fields of a record's DTOs a summary is made of", () => {
  const scope = scopeOf("acme");
  const sheet = {
    history: ["draft", "paid"],
    prices: [1, 2],
    body: "heavy text",
    main: { account: "acct-1", amount: 9 },
    lines: [
      { account: "acct-2", amount: 1 },
      { account: "acct-3", amount: 2 },
    ],
  };
  const masked = (line: { account: string; amount: number }) => ({ ...line, account: "<account>" });

  it("a text, a scalar list, an enum list, a nested DTO and a list of DTOs, each from its masked copy, by the value's own digest", () => {
    const shown = maskedDtoValue(Sheet, sheet, displayMask, undefined, scope) as Record<
      string,
      { hmac: string; count?: number }
    >;

    expect(shown.body?.hmac).toBe(hmacOf("heavy text", "acme"));
    expect(shown.prices?.hmac).toBe(hmacOf([1, 2], "acme"));
    expect(shown.history?.hmac).toBe(hmacOf(["draft", "paid"], "acme"));
    expect(shown.main?.hmac).toBe(hmacOf(masked(sheet.main), "acme"));
    expect(shown.lines?.hmac).toBe(hmacOf(sheet.lines.map(masked), "acme"));
    expect(shown.lines?.count).toBe(2);
    expect(shown.main).not.toHaveProperty("count");
  });
});

class Unmarked {
  @Text({ prompt: "p" })
  name!: string;
}

describe("#1689 AC5: the classes a record's walk takes", () => {
  /** A class whose only mark is a summary field: it is a class of the walk under a scope and none without one. */
  class Heavy {
    @Text({ prompt: "p", observability: "summary" })
    body!: string;
  }
  const scope = scopeOf("acme");
  const record = { call: { body: "heavy text" } };
  const mapOf = (...classes: (new () => object)[]) =>
    new Map<string, new () => object>(classes.map((one) => [one.name, one]));

  it("a class with only a summary field is taken under a scope and left out without one, the same graph asked in either order", () => {
    for (const order of [
      ["whole", "summarised", "whole", "summarised"],
      ["summarised", "whole", "summarised", "whole"],
    ] as const) {
      const dtos = mapOf(Heavy);
      for (const ask of order) {
        const shown = (
          ask === "summarised"
            ? maskedSensitiveValue(dtos, record, displayMask, scope)
            : maskedSensitiveValue(dtos, record, displayMask)
        ) as { call: { body: unknown } };
        if (ask === "summarised") expect(shown.call.body).toMatchObject({ $summary: "text" });
        else expect(shown.call.body).toBe("heavy text");
        // nothing to mask: the record comes back as it is, not as a copy
        if (ask === "whole") expect(shown).toBe(record);
      }
    }
  });

  it("a class with a sensitive field is taken with and without a scope; a graph of classes with neither has none to walk", () => {
    const lineRecord = { l: { account: "a", amount: 1 } };
    const sensitiveOnly = mapOf(Line);
    const plain = mapOf(Unmarked);

    expect(maskedSensitiveValue(sensitiveOnly, lineRecord, displayMask)).toEqual({
      l: { account: "<account>", amount: 1 },
    });
    expect(maskedSensitiveValue(mapOf(Line), lineRecord, displayMask, scope)).toEqual({
      l: { account: "<account>", amount: 1 },
    });
    expect(maskedSensitiveValue(plain, lineRecord, displayMask, scope)).toBe(lineRecord);
    expect(maskedSensitiveValue(plain, lineRecord, displayMask)).toBe(lineRecord);
  });
});

describe("#1689 AC5: the tenant a digest at an observer's call is bound to", () => {
  const key = purposeKeyOf("tenant-root", PiiKeyPurpose.FieldSummary);
  const sheet = marked(Sheet, { body: "heavy", history: [], prices: [], lines: [] });
  const digestOf = (shown: unknown): string => (shown as { body: { hmac: string } }).body.hmac;
  const bound = (tenantId: string): string =>
    createHmac("sha256", key).update(`agboss:summary:v1\0${tenantId}\0"heavy"`).digest("hex");

  it("the tenant of the work at hand: the scope's, else the running step's, none outside both", async () => {
    // as a token is: a span's digest is its tenant's, whichever step's context the work runs in
    expect(inTenant("acme", observerScopeOf(key))).toEqual({ key, tenantId: "acme" });
    expect(
      await inTenantFrame("globex", () => Promise.resolve(inTenant("acme", observerScopeOf(key)))),
    ).toEqual({ key, tenantId: "acme" });
    expect(observerScopeOf(key)()).toEqual({ key, tenantId: "" });
    expect(await inTenantFrame("globex", () => Promise.resolve(observerScopeOf(key)()))).toEqual({
      key,
      tenantId: "globex",
    });
  });

  it("the observability mask binds a digest to the step's tenant, and to none outside one", async () => {
    const set = new PiiPolicySet([], "field-key", [], "field-key");
    const mask = observabilityMaskOf(set, undefined, undefined, key);

    const acme = await inTenantFrame("acme", () => mask.value(sheet));
    const globex = await inTenantFrame("globex", () => Promise.resolve(mask.valueNow?.(sheet)));
    const none = await mask.value(sheet);

    expect(digestOf(acme)).toBe(bound("acme"));
    expect(digestOf(globex)).toBe(bound("globex"));
    expect(digestOf(none)).toBe(bound(""));
  });

  it("the mask that has no key shows no digest, in a step or out of one", async () => {
    const inStep = await inTenantFrame("acme", () => NO_OBSERVABILITY_MASK.value(sheet));
    const outside = NO_OBSERVABILITY_MASK.valueNow?.(sheet);
    const traced = await inTenantFrame("acme", () => NO_OBSERVABILITY_MASK.traceData(sheet));

    for (const shown of [inStep, outside, traced])
      expect((shown as { body: object }).body).toEqual({ $summary: "text", bytes: 7 });
  });

  it("a child's own records are summarised under the tenant of the step that records them, none outside one", async () => {
    const pii = { summaryKey: key, fieldKey: "field-key", previousFieldKey: undefined };
    const dtos = new Map<string, new () => object>([["Sheet", Sheet]]);
    const child = { stored: { pii }, records: { graph: { nodes: new Map(), dtos } } } as never;
    const own = {
      actionCalls: [
        {
          input: {
            sheet: { body: "heavy", history: [], prices: [], lines: [], main: { amount: 1 } },
          },
        },
      ],
    } as never;
    const bodyOf = (records: unknown): string =>
      (records as { actionCalls: { input: { sheet: { body: { hmac: string } } } }[] })
        .actionCalls[0]?.input.sheet.body.hmac ?? "";

    const inAcme = await inTenantFrame("acme", () => Promise.resolve(maskedOwnOf(child, own)));
    const outside = maskedOwnOf(child, own);

    expect(bodyOf(inAcme)).toBe(bound("acme"));
    expect(bodyOf(outside)).toBe(bound(""));
  });
});
