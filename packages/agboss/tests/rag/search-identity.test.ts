/**
 * #1477 — what tells one search of a knowledge base from another besides its query: `topK` as resolved, the scope, the
 * filter by its meaning (the order of its keys says nothing, a date is not its text) — a filter and a custom scope id as a
 * keyed digest, bound to the tenant and the `@Rag`, or as a mark that equals none.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Nested, Text } from "../../src/dto/index.js";
import { registerDto } from "../../src/dto/metadata.js";
import { PiiAction } from "../../src/index.js";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";
import { RagScope } from "../../src/rag/index.js";
import {
  currentSearch,
  inSearch,
  isComparable,
  knowSearchKey,
  NOT_COMPARABLE,
  searchFieldOf,
  searchIdentityOf,
  type RagSearchIdentity,
} from "../../src/rag/search-identity.js";

const services = {};
knowSearchKey(services, { key: "a-pii-key", isInstanceKey: false });
const AT = { services, tenantId: "acme", rag: "docs-rag" };
const SHARED: RagSearchIdentity = { topK: 3, scope: RagScope.Shared };
const digestOf = (filter: unknown, at = AT): string | undefined =>
  searchIdentityOf({}, { topK: 3, filter }, at).filter;

describe("the identity of a search", () => {
  it("is its topK and its scope; a tenant and an owner are named by the scope alone, a custom id by its digest", () => {
    const key = (scope: RagScope, scopeId = "id-1") => ({ tenantId: "acme", scopeId, scope });
    const of = (scope: RagScope, scopeId?: string) =>
      searchIdentityOf(key(scope, scopeId), { topK: 1 }, AT);

    expect(searchIdentityOf({}, { topK: 3 }, AT)).toEqual(SHARED);
    expect(of(RagScope.Tenant)).toEqual({ topK: 1, scope: "tenant" });
    expect(of(RagScope.Owner)).toEqual({ topK: 1, scope: "owner" });
    const custom = of(RagScope.Custom);
    const expectedScopeId = createHmac("sha256", purposeKeyOf("a-pii-key", PiiKeyPurpose.RagSearch))
      .update(JSON.stringify([AT.tenantId, AT.rag, "scope", "id-1"]))
      .digest("hex")
      .replace(/[0-9a-f]/gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    expect(custom).toEqual({
      topK: 1,
      scope: "custom",
      scopeId: expectedScopeId,
    });
    expect(of(RagScope.Custom)).toEqual(custom);
    expect(of(RagScope.Custom, "id-2")).not.toEqual(custom);
    expect(isComparable(custom)).toBe(true);
    expect(NOT_COMPARABLE).toBe("not-comparable");
    const expectedFilter = createHmac("sha256", purposeKeyOf("a-pii-key", PiiKeyPurpose.RagSearch))
      .update(JSON.stringify([AT.tenantId, AT.rag, "filter", JSON.stringify({ a: 1 })]))
      .digest("hex")
      .replace(/[0-9a-f]/gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    expect(digestOf({ a: 1 })).toBe(expectedFilter);
  });

  it("reads a filter by its meaning: any order of its keys at every depth, an undefined field as none", () => {
    const written = digestOf({ b: 1, a: { d: [1, { y: 1, x: null }], c: true }, e: undefined });

    expect(written).toMatch(/^[a-p]{64}$/);
    expect(digestOf({ a: { c: true, d: [1, { x: null, y: 1 }] }, b: 1 })).toBe(written);
    expect(digestOf({ a: { c: true, d: [{ x: null, y: 1 }, 1] }, b: 1 })).not.toBe(written);
    expect(digestOf({ a: { c: false, d: [1, { x: null, y: 1 }] }, b: 1 })).not.toBe(written);
    expect(digestOf(Object.assign(Object.create(null) as object, { b: 1 }))).toBe(
      digestOf({ b: 1 }),
    );
  });

  it("keeps a date and a big integer apart from the text that looks like them", () => {
    const at = new Date("2026-01-05T09:00:00.000Z");

    expect(digestOf({ at: new Date(at) })).toBe(digestOf({ at }));
    expect(digestOf({ at })).not.toBe(digestOf({ at: {} }));
    expect(digestOf({ at })).not.toBe(digestOf({ at: new Date("2026-01-05T09:00:01.000Z") }));
    expect(digestOf({ at })).not.toBe(digestOf({ at: { "": at.toISOString() } }));
    expect(digestOf({ at: at.toISOString() })).not.toBe(digestOf({ at }));
    expect(digestOf({ id: 9007199254740993n })).not.toBe(digestOf({ id: "9007199254740993" }));
    expect(digestOf({ id: 9007199254740993n })).not.toBe(
      digestOf({ id: { "": "9007199254740993" } }),
    );
    expect(digestOf({ id: 9007199254740993n })).not.toBe(digestOf({ id: 9007199254740992n }));
  });

  it("is bound to its tenant, its knowledge base and the application's key", () => {
    const filter = { author: "ann" };
    const others = {};
    knowSearchKey(others, { key: "another-key", isInstanceKey: false });

    const all = [
      digestOf(filter),
      digestOf(filter, { ...AT, tenantId: "globex" }),
      digestOf(filter, { ...AT, rag: "other-rag" }),
      digestOf(filter, { ...AT, services: others }),
    ];
    expect(new Set(all).size).toBe(4);
    expect(all).not.toContain(NOT_COMPARABLE);
  });

  it("is a mark that equals none without a key, or with one of the instance's own", () => {
    const own = {};
    knowSearchKey(own, { key: "made-at-start", isInstanceKey: true });

    for (const keyless of [{}, own]) {
      const at = { ...AT, services: keyless };
      const custom = { tenantId: "acme", scope: RagScope.Custom, scopeId: "ann" };
      expect(digestOf({ author: "ann" }, at)).toBe(NOT_COMPARABLE);
      expect(isComparable(searchIdentityOf(custom, { topK: 1 }, at))).toBe(false);
      expect(isComparable(searchIdentityOf({}, { topK: 1 }, at))).toBe(true);
    }
  });

  it.each([
    ["a function", { by: () => true }],
    ["a map", { by: new Map([["a", 1]]) }],
    ["not a number", { by: Number.NaN }],
    ["an invalid date", { by: new Date("never") }],
  ])("is a mark that equals none for a filter with %s", (_, filter) => {
    const search = searchIdentityOf({}, { topK: 3, filter }, AT);

    expect(search.filter).toBe(NOT_COMPARABLE);
    expect(isComparable(search)).toBe(false);
  });

  it("is a mark for a filter that holds itself, and a digest for a deep one", () => {
    const own: Record<string, unknown> = {};
    own.self = own;
    const nested = (depth: number): unknown => (depth === 0 ? 1 : { a: nested(depth - 1) });
    const nestedArray = (depth: number): unknown => (depth === 0 ? 1 : [nestedArray(depth - 1)]);

    expect(digestOf(own)).toBe(NOT_COMPARABLE);
    expect(digestOf(nested(32))).not.toBe(NOT_COMPARABLE);
    expect(digestOf(nested(33))).toBe(NOT_COMPARABLE);
    expect(digestOf(nestedArray(32))).not.toBe(NOT_COMPARABLE);
    expect(digestOf(nestedArray(33))).toBe(NOT_COMPARABLE);
  });

  it("throws on what the filter itself throws", () => {
    const filter = {
      get by(): never {
        throw new Error("no filter");
      },
    };

    expect(() => digestOf(filter)).toThrow("no filter");
  });
});

describe("a filter's own DTO", () => {
  class PersonFilterDto {
    @Text({ prompt: "who", sensitive: PiiAction.tokenize(), optional: true })
    who?: string;

    @Text({ prompt: "a card", sensitive: PiiAction.mask(), optional: true })
    card?: string;
  }

  class NestedFilterDto {
    @Nested(PersonFilterDto)
    person!: PersonFilterDto;
  }

  const personOf = (values: Partial<PersonFilterDto>): PersonFilterDto =>
    Object.assign(new PersonFilterDto(), values);

  it("digests a tokenized field, and leaves no digest of one its mask hides", () => {
    expect(digestOf(personOf({ who: "ann" }))).toBe(digestOf(personOf({ who: "ann" })));
    expect(digestOf(personOf({ who: "ann" }))).not.toBe(digestOf(personOf({ who: "bob" })));
    expect(digestOf(personOf({ card: "4111" }))).toBe(NOT_COMPARABLE);
    expect(digestOf({ any: personOf({ card: undefined }) })).not.toBe(NOT_COMPARABLE);
    const nullCard = Object.defineProperty(new PersonFilterDto(), "card", {
      value: null,
      enumerable: true,
    });
    expect(digestOf(nullCard)).not.toBe(NOT_COMPARABLE);
  });

  it("is read at every depth, a plain object by the class its field names", () => {
    class SafeCardDto {
      @Text({ prompt: "a card", optional: true })
      card?: string;
    }
    registerDto(SafeCardDto);
    const nested = (person: object) => Object.assign(new NestedFilterDto(), { person });

    expect(digestOf(nested({ card: "4111" }))).toBe(NOT_COMPARABLE);
    expect(digestOf(nested(Object.assign(Object.create(null) as object, { card: "4111" })))).toBe(
      NOT_COMPARABLE,
    );
    expect(digestOf(nested(Object.assign(new SafeCardDto(), { card: "4111" })))).not.toBe(
      NOT_COMPARABLE,
    );
    expect(digestOf({ any: [personOf({ card: "4111" })] })).toBe(NOT_COMPARABLE);
    expect(digestOf(nested({ who: "ann" }))).not.toBe(NOT_COMPARABLE);
  });
});

describe("a search in progress", () => {
  it("is known while its source is read, and on what it found; two searches may share an object", async () => {
    const found = { results: [] };
    const other: RagSearchIdentity = { topK: 9, scope: RagScope.Tenant };
    const seen: (RagSearchIdentity | undefined)[] = [];
    const retrieve = () => {
      seen.push(currentSearch());
      return Promise.resolve(found);
    };

    const [first, second] = await Promise.all([
      inSearch(SHARED, retrieve),
      inSearch(other, retrieve),
    ]);

    expect(seen).toEqual([SHARED, other]);
    expect(first).toEqual(found);
    expect([searchFieldOf(first), searchFieldOf(second)]).toEqual([
      { search: SHARED },
      { search: other },
    ]);
    expect(currentSearch()).toBeUndefined();
    expect(searchFieldOf(found)).toStrictEqual({});
    expect(Object.hasOwn(searchFieldOf(found), "search")).toBe(false);
  });
});
