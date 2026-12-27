/**
 * #1471 (decision 118) — the write guard and the map of an anonymisation, on a rewrite book and a key ring of the
 * test's own: what is replaced and what is not, what is hashed once, what refuses.
 */
import { describe, expect, it } from "vitest";
import {
  ActorGuard,
  anonymisingMap,
  type ActorGuardKeys,
  type RewriteBook,
  type RewriteRow,
} from "../../src/core/actors/actor-guard.js";
import { ActorShape, actorIdsOf, rewrittenActors } from "../../src/core/actors/actor-shapes.js";
import { ActorKeyMismatchError, ActorKeyMissingError } from "../../src/core/erasure-errors.js";

const ring: ActorGuardKeys = {
  lookupHashesOf: (_tenantId, id) => [`h:${id}`],
  orgPseudonymOf: (_tenantId, org) => `anon-org:${org}`,
  keyChecks: () => ["k"],
};

function book(rows: Record<string, RewriteRow>, over: Partial<RewriteBook> = {}) {
  const asked: string[] = [];
  const made: RewriteBook = {
    hasAny: () => Object.keys(rows).length > 0,
    hasUnreadable: () => false,
    rewriteOf: (_tenantId, hashes) => {
      asked.push(...hashes);
      return hashes.map((hash) => rows[hash]).find((row) => row !== undefined);
    },
    ...over,
  };
  return { made, asked };
}

describe("#1471: the map of one anonymisation", () => {
  const actor = { id: "emp-7", pseudonym: "anon:1", anonymiseOrgId: true };

  it("replaces the actor's id and no other", () => {
    const map = anonymisingMap(ring, "t", actor);
    expect(map.id("emp-7")).toBe("anon:1");
    expect(map.id("emp-8")).toBe("emp-8");
  });

  it("replaces the organisation of the actor, or of its pseudonym, once, and only when asked", () => {
    const map = anonymisingMap(ring, "t", actor);
    expect(map.org("acme", "emp-7")).toBe("anon-org:acme");
    expect(map.org("acme", "anon:1")).toBe("anon-org:acme");
    expect(map.org("acme", "emp-8")).toBe("acme");
    expect(map.org("anon-org:acme", "emp-7")).toBe("anon-org:acme");
    expect(
      anonymisingMap(ring, "t", { ...actor, anonymiseOrgId: false }).org("acme", "emp-7"),
    ).toBe("acme");
  });
});

describe("#1471: the write guard", () => {
  const rows = {
    "h:emp-7": { pseudonym: "anon:1", anonymiseOrgId: true },
    "h:emp-9": { pseudonym: "anon:2", anonymiseOrgId: false },
  };
  const notice = [
    { actor: { id: "emp-7", orgId: "acme" }, assignees: ["emp-7", "emp-8"] },
    { actor: { id: "emp-9", orgId: "acme" }, assignees: ["emp-7"] },
  ];

  it("a tenant with no rewrite gets its value back as it is, no key asked", () => {
    const { made } = book({});
    const guard = new ActorGuard(made, () => {
      throw new Error("the key is never read");
    });
    const value = [{ actor: { id: "emp-7" } }];
    expect(guard.value("t", ActorShape.Notices, value)).toBe(value);
  });

  it("replaces every anonymised id, the organisation of those whose flag is raised, and hashes each id once", () => {
    const { made, asked } = book(rows);
    const guard = new ActorGuard(made, () => ring);
    expect(guard.value("t", ActorShape.Notices, notice)).toEqual([
      { actor: { id: "anon:1", orgId: "anon-org:acme" }, assignees: ["anon:1", "emp-8"] },
      { actor: { id: "anon:2", orgId: "acme" }, assignees: ["anon:1"] },
    ]);
    expect(asked.filter((hash) => hash === "h:emp-7")).toHaveLength(1);
    expect(asked).toEqual(["h:emp-7", "h:emp-8", "h:emp-9"]);
  });

  it("a recipient's id is guarded as one", () => {
    const { made } = book(rows);
    const guard = new ActorGuard(made, () => ring);
    expect(guard.id("t", "emp-7")).toBe("anon:1");
    expect(guard.id("t", "emp-8")).toBe("emp-8");
  });

  it("keeps an unerased actor's externalRef and strips an erased actor's in a tenant with a rewrite", () => {
    const { made } = book(rows);
    const guard = new ActorGuard(made, () => ring);
    const unerased = { actor: { id: "emp-8" }, assignees: ["emp-8"], externalRef: "keep-ref" };
    expect(guard.value("t", ActorShape.AnswerRecord, unerased)).toStrictEqual(unerased);
    const erased = { actor: { id: "emp-7" }, assignees: ["emp-7"], externalRef: "drop-ref" };
    expect(guard.value("t", ActorShape.AnswerRecord, erased)).toStrictEqual({
      actor: { id: "anon:1" },
      assignees: ["anon:1"],
    });
  });

  it("refuses without a key, and with a rewrite no key it holds can read", () => {
    const { made } = book(rows);
    expect(() =>
      new ActorGuard(made, () => undefined).value("t", ActorShape.Notices, notice),
    ).toThrow(ActorKeyMissingError);
    const unreadable = book(rows, {
      hasUnreadable: (_tenantId, checks) => !checks.includes("other"),
    }).made;
    expect(() =>
      new ActorGuard(unreadable, () => ring).value("t", ActorShape.Notices, notice),
    ).toThrow(ActorKeyMismatchError);
  });
});

describe("#1471: the walkers keep what is not an actor", () => {
  const map = {
    id: (id: string) => `<${id}>`,
    org: (org: string) => `[${org}]`,
    isErased: () => false,
  };

  it("touch only the fields a shape names, only where they hold what they should", () => {
    const value = [
      { actor: null, assignees: "emp-7", previousAssignees: [1, "emp-7"] },
      { actor: [{ id: "emp-7" }], assignees: [] },
      { actor: { id: 5, orgId: "acme" } },
      { actor: { id: "emp-7" } },
      { other: { id: "emp-7" } },
    ];
    expect(rewrittenActors(ActorShape.Notices, value, map)).toStrictEqual([
      { actor: null, assignees: "emp-7", previousAssignees: [1, "<emp-7>"] },
      { actor: [{ id: "emp-7" }], assignees: [] },
      { actor: { id: 5, orgId: "acme" } },
      { actor: { id: "<emp-7>" } },
      { other: { id: "emp-7" } },
    ]);
    expect(actorIdsOf(ActorShape.Notices, value)).toStrictEqual(["emp-7"]);
  });

  it("a field that is absent or undefined stays so, a non-object stays as it is", () => {
    expect(
      rewrittenActors(ActorShape.PauseAnswer, { actor: undefined, reason: "emp-7" }, map),
    ).toStrictEqual({ actor: undefined, reason: "emp-7" });
    expect(rewrittenActors(ActorShape.PauseAnswer, { reason: "x" }, map)).toStrictEqual({
      reason: "x",
    });
    expect(rewrittenActors(ActorShape.PauseAnswer, null, map)).toBeNull();
    expect(
      rewrittenActors(ActorShape.PauseAnswer, [{ actor: { id: "emp-7" } }], map),
    ).toStrictEqual([{ actor: { id: "emp-7" } }]);
    expect(
      rewrittenActors(ActorShape.PauseAnswer, { actor: { id: "emp-7", orgId: "acme" } }, map),
    ).toStrictEqual({
      actor: { id: "<emp-7>", orgId: "[acme]" },
    });
  });

  it("a pause answer names its actor only: assignees and a trail beside it are not read", () => {
    const answer = {
      actor: { id: "emp-7" },
      assignees: ["emp-7"],
      trail: [{ actor: { id: "emp-7" } }],
    };
    expect(rewrittenActors(ActorShape.PauseAnswer, answer, map)).toStrictEqual({
      ...answer,
      actor: { id: "<emp-7>" },
    });
    expect(actorIdsOf(ActorShape.PauseAnswer, answer)).toStrictEqual(["emp-7"]);
  });

  it("a text or a number where an object is read is kept as it is, never spread into one", () => {
    expect(rewrittenActors(ActorShape.Pause, "emp-7", map)).toBe("emp-7");
    expect(rewrittenActors(ActorShape.Pause, 7, map)).toBe(7);
    expect(rewrittenActors(ActorShape.Pause, true, map)).toBe(true);
  });

  it("a transition's actor is one id: text mapped, anything else kept", () => {
    expect(rewrittenActors(ActorShape.Transition, "emp-7", map)).toBe("<emp-7>");
    expect(rewrittenActors(ActorShape.Transition, 5, map)).toBe(5);
    expect(rewrittenActors(ActorShape.Transition, null, map)).toBeNull();
  });
});
