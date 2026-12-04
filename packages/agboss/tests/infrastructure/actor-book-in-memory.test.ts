/**
 * #1471 (decisions 118 and 122) — the rewrite book of the in-memory stores: a tenant's anonymised actors by lookup
 * hash, a pseudonym kept once given, the organisation's flag only ever raised, a tenant's erasure forgetting all.
 */
import { describe, expect, it } from "vitest";
import { InMemoryActors } from "../../src/infrastructure/in-memory-actors.js";

const rewrite = (
  lookupHash: string,
  over: { pseudonym?: string; anonymiseOrgId?: boolean; keyChecks?: string[] } = {},
) => ({
  lookupHash,
  pseudonym: over.pseudonym ?? "p",
  anonymiseOrgId: over.anonymiseOrgId ?? false,
  keyChecks: over.keyChecks ?? ["k1"],
});

describe("the in-memory rewrite book", () => {
  it("has rewrites only for a tenant that recorded one, and none after it is forgotten", () => {
    const book = new InMemoryActors();
    expect(book.hasAny("t")).toBe(false);
    book.record("t", []);
    expect(book.hasAny("t")).toBe(false);
    book.record("t", [rewrite("h1")]);
    expect(book.hasAny("t")).toBe(true);
    expect(book.hasAny("other")).toBe(false);
    expect(book.forgetTenant("t")).toBe(1);
    expect(book.hasAny("t")).toBe(false);
    expect(book.forgetTenant("t")).toBe(0);
  });

  it("counts what a forgotten tenant held, under every key", () => {
    const book = new InMemoryActors();
    book.record("t", [rewrite("h1"), rewrite("h2")]);
    book.record("u", [rewrite("h3")]);
    expect(book.forgetTenant("t")).toBe(2);
    expect(book.hasAny("u")).toBe(true);
  });

  it("keeps the first pseudonym, only raises the organisation's flag, takes the latest key checks", () => {
    const book = new InMemoryActors();
    book.record("t", [rewrite("h1", { pseudonym: "first" })]);
    book.record("t", [
      rewrite("h1", { pseudonym: "second", anonymiseOrgId: true, keyChecks: ["k2"] }),
    ]);
    book.record("t", [
      rewrite("h1", { pseudonym: "third", anonymiseOrgId: false, keyChecks: ["k3"] }),
    ]);
    expect(book.recordOf("t", ["h1"])).toEqual({
      lookupHash: "h1",
      pseudonym: "first",
      anonymiseOrgId: true,
      keyChecks: ["k3"],
    });
    book.record("t", [rewrite("h2", { anonymiseOrgId: false })]);
    expect(book.recordOf("t", ["h2"])?.anonymiseOrgId).toBe(false);
  });

  it("finds a rewrite under the first of the hashes that has one, and tells an unreadable one", () => {
    const book = new InMemoryActors();
    book.record("t", [rewrite("old", { pseudonym: "po", keyChecks: ["ko"] })]);
    expect(book.recordOf("t", ["new", "old"])?.pseudonym).toBe("po");
    expect(book.recordOf("t", ["new"])).toBeUndefined();
    expect(book.recordOf("other", ["old"])).toBeUndefined();
    expect(book.hasUnreadable("t", ["ko"])).toBe(false);
    expect(book.hasUnreadable("t", ["kx"])).toBe(true);
    expect(book.hasUnreadable("other", ["kx"])).toBe(false);
  });
});
