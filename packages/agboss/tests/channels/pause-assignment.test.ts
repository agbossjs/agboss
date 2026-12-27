/** #1520: whom a pause is for — how a list is read, what is wrong with one, and who a channel verified in a group. */
import { describe, expect, it } from "vitest";
import {
  assigneesProblemOf,
  assignmentFrom,
  assignmentLabels,
  isForSomebody,
  isSameAssignment,
  MAX_ASSIGNEES,
} from "../../src/channels/pause-assignment.js";
import { copiedActor, isVerifiedIn, verifiedActor } from "../../src/channels/verified-actor.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";

const many = (count: number) => Array.from({ length: count }, (_, index) => `u-${String(index)}`);

describe("a list of assignees", () => {
  it("a text is a person, however it looks; a group is one only when declared; one orgId holds for all", () => {
    expect(
      assignmentFrom(["-100", { id: "U1" }, { group: "-100" }, { group: "C", orgId: "T" }]),
    ).toEqual({
      assignees: ["-100", "U1"],
      assigneeGroups: ["-100", "C"],
      assigneeOrgId: "T",
    });
    expect(assignmentFrom([{ group: "C" }])).toStrictEqual({ assigneeGroups: ["C"] });
    expect(assignmentFrom(["U1"])).toStrictEqual({ assignees: ["U1"] });
  });

  it.each<[string, readonly unknown[]]>([
    ["one person", ["U1"]],
    ["the most", many(MAX_ASSIGNEES)],
    ["a person and a group of one id", ["7", { group: "7" }]],
    [
      "one organisation, named twice",
      [
        { id: "U1", orgId: "T" },
        { group: "C", orgId: "T" },
      ],
    ],
  ])("%s is right", (_what, list) => {
    expect(assigneesProblemOf(list)).toBeUndefined();
  });

  it.each<[string, unknown, number | undefined, RegExp]>([
    ["no list", "U1", undefined, /a list of one to 100/],
    ["nobody", [], undefined, /a list of one to 100/],
    ["too many", many(MAX_ASSIGNEES + 1), undefined, /a list of one to 100/],
    ["a blank text", ["U1", " "], 1, /an assignee is a key's text/],
    ["a number", [7], 0, /a non-empty text, \{ id, orgId \} or \{ group \}/],
    ["null", [null], 0, /a non-empty text/],
    ["a list in the list", [["U1"]], 0, /a non-empty text/],
    ["neither a person nor a group", [{ orgId: "T" }], 0, /a non-empty text/],
    ["both at once", [{ id: "U1", group: "C" }], 0, /a non-empty text/],
    ["a misspelt key", [{ group: "C", orgID: "T" }], 0, /a non-empty text/],
    ["a group that is no text", [{ group: 7 }], 0, /a non-empty text/],
    ["a blank orgId", [{ id: "U1", orgId: "" }], 0, /an assignee is a key's text/],
    ["a person twice", ["U1", { id: "U1" }], undefined, /named once/],
    ["a group twice", [{ group: "C" }, { group: "C" }], undefined, /named once/],
    [
      "two organisations",
      [
        { id: "U1", orgId: "T1" },
        { id: "U2", orgId: "T2" },
      ],
      undefined,
      /one orgId/,
    ],
  ])("%s is wrong", (_what, list, index, reason) => {
    const problem = assigneesProblemOf(list);
    expect(problem?.reason).toMatch(reason);
    expect(problem?.index).toBe(index);
  });

  it("is told as people read it, and is for somebody when it names a person or a group", () => {
    const both = { assignees: ["ann"], assigneeGroups: ["C"] };
    expect(assignmentLabels(both)).toEqual(["ann", "group C"]);
    expect(assignmentLabels({})).toEqual([]);
    expect([both, { assignees: ["a"] }, { assigneeGroups: ["C"] }].map(isForSomebody)).toEqual([
      true,
      true,
      true,
    ]);
    expect(isForSomebody({})).toBe(false);
  });

  it("two are the same only when every part is", () => {
    const one = { assignees: ["a", "b"], assigneeGroups: ["C"], assigneeOrgId: "T" };
    expect(isSameAssignment(one, { ...one, assignees: ["a", "b"] })).toBe(true);
    expect(isSameAssignment({}, {})).toBe(true);
    for (const other of [
      { ...one, assignees: ["a"] },
      { ...one, assignees: ["b", "a"] },
      { ...one, assigneeGroups: ["D"] },
      { ...one, assigneeOrgId: "U" },
      { assignees: one.assignees, assigneeOrgId: "T" },
      {},
    ]) {
      expect(isSameAssignment(one, other)).toBe(false);
      expect(isSameAssignment(other, one)).toBe(false);
    }
  });
});

describe("a verified actor", () => {
  const ann = { id: "U1", orgId: "T1", name: "Ann" };

  it("is the person's id and organisation, frozen, with nothing on it that says a group", () => {
    const actor = verifiedActor(ann, { groups: ["C"] });
    expect(actor).toStrictEqual({ id: "U1", orgId: "T1" });
    expect(Object.isFrozen(actor)).toBe(true);
    expect(Reflect.ownKeys(verifiedActor({ id: "U1" }, { groups: ["C"] }))).toEqual(["id"]);
  });

  it("is in the groups named and in no other; the core's own copy keeps them, any other loses them", () => {
    const actor = verifiedActor(ann, { groups: ["C", "D"] });
    expect(isVerifiedIn(actor, ["X", "D"])).toBe(true);
    expect(isVerifiedIn(actor, ["X"])).toBe(false);
    expect(isVerifiedIn(actor, [])).toBe(false);
    const copy = copiedActor(actor);
    expect(copy).toStrictEqual({ id: "U1", orgId: "T1" });
    expect(isVerifiedIn(copy, ["C"])).toBe(true);
    expect(isVerifiedIn({ ...actor }, ["C"])).toBe(false);
    expect(copiedActor(ann)).toStrictEqual({ id: "U1", orgId: "T1" });
    expect(Object.isFrozen(copiedActor(ann))).toBe(false);
    expect(copiedActor({ id: "U1" })).toStrictEqual({ id: "U1" });
    expect(isVerifiedIn(copiedActor(ann), ["C"])).toBe(false);
  });

  it("the list it was made of may change afterwards: the verified groups do not", () => {
    const groups = ["C"];
    const actor = verifiedActor(ann, { groups });
    groups.push("D");
    expect(isVerifiedIn(actor, ["D"])).toBe(false);
  });

  it.each([
    [{ id: " " }, ["C"], "actor.id", /is a key's text \(/],
    [{ id: 7 as never }, ["C"], "actor.id", /^is a key's text$/],
    [{ id: "U1", orgId: "" }, ["C"], "actor.orgId", /is a key's text \(/],
    [{ id: "U1" }, [""], "groups", /is a key's text \(/],
  ])("%j in %j is refused", (actor, groups, path, reason) => {
    let caught: unknown;
    try {
      verifiedActor(actor, { groups });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationError.DtoInvalid);
    expect(caught).toMatchObject({
      dto: "VerifiedActor",
      issues: [{ path, reason: expect.stringMatching(reason) }],
    });
  });
});
