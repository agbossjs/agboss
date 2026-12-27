/**
 * #1471 — the references a channel gave an erased actor's pauses: which go from a closed pause, an open one, the answer
 * log, a waiting run's copy and a notice, under the raw id and under the pseudonym alike.
 */
import { describe, expect, it } from "vitest";
import {
  ActorGuard,
  anonymisingMap,
  isActorPseudonym,
  type ActorGuardKeys,
} from "../../src/core/actors/actor-guard.js";
import { erasedReferencesOf, withoutReferences } from "../../src/core/actors/actor-references.js";
import { ActorShape, rewrittenActors } from "../../src/core/actors/actor-shapes.js";

const PSEUDONYM = `anon:${"0a".repeat(16)}`;
const ring: ActorGuardKeys = {
  lookupHashesOf: (_tenantId, id) => [`h:${id}`],
  orgPseudonymOf: (_tenantId, org) => org,
  keyChecks: () => ["k"],
};
const map = anonymisingMap(ring, "t", {
  id: "emp-7",
  pseudonym: PSEUDONYM,
  anonymiseOrgId: false,
});
const opened = (assignees: readonly string[], externalRef: string) => ({
  action: "opened",
  assignees,
  externalRef,
});
const rewritten = (shape: ActorShape, value: unknown) => rewrittenActors(shape, value, map);

describe("the references of an erased actor's pauses", () => {
  it.each([
    ["assigned now", { assignees: ["emp-7", "emp-8"], trail: [opened([], "r-1")] }],
    ["assigned before", { assignees: ["emp-8"], trail: [opened(["emp-7"], "r-1")] }],
    ["answered", { assignees: [], answer: { actor: { id: "emp-7" } }, trail: [opened([], "r-1")] }],
    ["named by its pseudonym", { assignees: [PSEUDONYM], trail: [opened([], "r-1")] }],
  ])("a closed pause the actor was %s loses its own and its trail's", (_name, pause) => {
    const kept = rewritten(ActorShape.Pause, { ...pause, status: "answered", externalRef: "r-1" });
    expect(JSON.stringify(kept)).not.toContain("r-1");
  });

  it("a closed pause of others, and one the actor only reassigned, keep theirs", () => {
    const others = {
      status: "answered",
      assignees: ["emp-8"],
      answer: { actor: { id: "emp-8" } },
      externalRef: "r-1",
      trail: [{ ...opened(["emp-8"], "r-1"), actor: { id: "emp-7" } }],
    };
    expect(rewritten(ActorShape.Pause, others)).toStrictEqual({
      ...others,
      trail: [{ ...opened(["emp-8"], "r-1"), actor: { id: PSEUDONYM } }],
    });
  });

  it.each([{ status: "pending" }, {}])(
    "an open pause (%o) keeps the reference it is answered by, and loses those of the pauses it replaced",
    (status) => {
      const trail = [opened(["emp-7"], "old"), opened(["emp-7", "emp-8"], "own"), "text"];
      expect(
        rewritten(ActorShape.Pause, { ...status, assignees: ["emp-8"], externalRef: "own", trail }),
      ).toStrictEqual({
        ...status,
        assignees: ["emp-8"],
        externalRef: "own",
        trail: [
          { action: "opened", assignees: [PSEUDONYM] },
          opened([PSEUDONYM, "emp-8"], "own"),
          "text",
        ],
      });
    },
  );

  it("an answer record and a waiting run's copy lose theirs, another's keep them", () => {
    const mine = { actor: { id: "emp-7" }, externalRef: "r-1" };
    const theirs = { actor: { id: "emp-8" }, assignees: ["emp-8"], externalRef: "r-2" };
    expect(rewritten(ActorShape.AnswerRecord, mine)).toStrictEqual({ actor: { id: PSEUDONYM } });
    expect(rewritten(ActorShape.AnswerRecord, theirs)).toStrictEqual(theirs);
    const waiting = { assignees: ["emp-7", "emp-8"], externalRef: "r-1" };
    expect(rewritten(ActorShape.PausedRun, { pending: [waiting, theirs] })).toStrictEqual({
      pending: [{ assignees: [PSEUDONYM, "emp-8"] }, theirs],
    });
  });

  it("a notice loses the previous reference when the actor was assigned then", () => {
    const mine = { previousAssignees: ["emp-7"], previousExternalRef: "r-1" };
    const theirs = { previousAssignees: ["emp-8"], previousExternalRef: "r-2" };
    expect(rewritten(ActorShape.Notices, [mine, theirs])).toStrictEqual([
      { previousAssignees: [PSEUDONYM] },
      theirs,
    ]);
  });

  it("a pause's mailboxes lose exactly the references its row lost", () => {
    const before = { externalRef: "own", trail: [opened([], "old"), opened([], "own")] };
    const erased = erasedReferencesOf(before, { externalRef: "own", trail: [] });
    expect([...erased]).toStrictEqual(["old"]);
    const notices = [{ previousExternalRef: "old" }, { previousExternalRef: "own" }, {}];
    expect(withoutReferences(notices, erased)).toStrictEqual([
      {},
      { previousExternalRef: "own" },
      {},
    ]);
    expect(withoutReferences(notices, new Set())).toBe(notices);
  });

  it("the write guard clears a pause that closes later and names the pseudonym only", () => {
    const guard = new ActorGuard(
      { hasAny: () => true, hasUnreadable: () => false, rewriteOf: () => undefined },
      () => ring,
    );
    const closed = { status: "answered", assignees: [PSEUDONYM, "emp-8"], externalRef: "r-1" };
    expect(guard.value("t", ActorShape.Pause, closed)).toStrictEqual({
      status: "answered",
      assignees: [PSEUDONYM, "emp-8"],
    });
  });

  it("handles null, non-array, and non-string entries without throwing or probing isErased unnecessarily", () => {
    const seen: string[] = [];
    const spyMap = {
      id: (id: string) => id,
      org: (org: string) => org,
      isErased: (id: string) => {
        seen.push(id);
        return true;
      },
    };
    expect(rewritten(ActorShape.Pause, null)).toBeNull();
    expect(rewritten(ActorShape.Pause, undefined)).toBeUndefined();
    expect(rewritten(ActorShape.AnswerRecord, null)).toBeNull();
    expect(rewritten(ActorShape.Notices, [null])).toStrictEqual([null]);
    expect(
      rewritten(ActorShape.Pause, {
        status: "pending",
        assignees: ["emp-8"],
        trail: [null, opened(["emp-7"], "old")],
      }),
    ).toStrictEqual({
      status: "pending",
      assignees: ["emp-8"],
      trail: [null, { action: "opened", assignees: [PSEUDONYM] }],
    });
    expect(rewrittenActors(ActorShape.AnswerRecord, { externalRef: "r-1" }, spyMap)).toStrictEqual({
      externalRef: "r-1",
    });
    expect(
      rewrittenActors(
        ActorShape.AnswerRecord,
        { actor: { id: 123 }, assignees: [123], externalRef: "keep" },
        spyMap,
      ),
    ).toStrictEqual({ actor: { id: 123 }, assignees: [123], externalRef: "keep" });
    expect(
      rewrittenActors(ActorShape.Notices, [{ previousAssignees: ["emp-7"] }], spyMap),
    ).toStrictEqual([{ previousAssignees: ["emp-7"] }]);
    expect(seen).toStrictEqual([]);
    expect([
      ...erasedReferencesOf({ trail: [{ action: "opened" }, "text"] }, { trail: [] }),
    ]).toStrictEqual([]);
    const bare = [{}];
    const hasUndefined = new Set<string>();
    hasUndefined.has = (value: string) => Object.is(value, undefined);
    expect(withoutReferences(bare, hasUndefined)).toBe(bare);
  });

  it("a pseudonym is the whole id, in the form the keyring gives", () => {
    expect(isActorPseudonym(PSEUDONYM)).toBe(true);
    for (const id of [`x${PSEUDONYM}`, `${PSEUDONYM}0`, "anon:7", "emp-7"])
      expect(isActorPseudonym(id)).toBe(false);
  });
});
