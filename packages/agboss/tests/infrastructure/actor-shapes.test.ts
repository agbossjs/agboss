/**
 * #1471 — where an actor sits in what the actor-bearing stores keep: the walkers find the ids of `actor` and
 * `assignees` in each stored shape, rewrite exactly those, and never touch a payload that happens to equal an id.
 */
import { describe, expect, it } from "vitest";
import {
  ActorShape,
  actorIdsOf,
  rewrittenActors,
  type ActorMap,
} from "../../src/core/actors/actor-shapes.js";

const map: ActorMap = {
  id: (id) => (id === "emp-7" ? "anon-1" : id),
  org: (org, id) => (id === "emp-7" ? `${org}!` : org),
  isErased: (id) => id === "emp-7" || id === "anon-1",
};

const entry = {
  action: "reassigned",
  actor: { id: "emp-7", orgId: "acme" },
  assignees: ["emp-7", "x"],
};

describe("#1471: actor shapes", () => {
  it("a pause names its assignees and its trail's actors and assignees", () => {
    const pause = {
      assignees: ["emp-7", "emp-8"],
      trail: [entry],
      input: { actor: { id: "emp-7" } },
      step: "emp-7",
    };
    expect(actorIdsOf(ActorShape.Pause, pause)).toStrictEqual(["emp-7", "emp-8", "x"]);
    expect(rewrittenActors(ActorShape.Pause, pause, map)).toStrictEqual({
      assignees: ["anon-1", "emp-8"],
      trail: [
        {
          action: "reassigned",
          actor: { id: "anon-1", orgId: "acme!" },
          assignees: ["anon-1", "x"],
        },
      ],
      input: { actor: { id: "emp-7" } },
      step: "emp-7",
    });
  });

  it("#1843: a call names the operator who settled it, on its own and in a history record; nothing else of it", () => {
    const call = {
      settlement: { outcome: "executed", actor: { id: "emp-7", orgId: "acme" }, reason: "emp-7" },
      request: { actor: { id: "emp-7" } },
    };
    const kept = {
      ...call,
      settlement: { outcome: "executed", actor: { id: "anon-1", orgId: "acme!" }, reason: "emp-7" },
    };
    expect(actorIdsOf(ActorShape.OutboundCall, call)).toStrictEqual(["emp-7"]);
    expect(rewrittenActors(ActorShape.OutboundCall, call, map)).toStrictEqual(kept);
    const pending = { status: "pending", actor: { id: "emp-7" } };
    expect(actorIdsOf(ActorShape.OutboundCall, pending)).toStrictEqual([]);
    expect(rewrittenActors(ActorShape.OutboundCall, pending, map)).toStrictEqual(pending);

    const record = { outboundCalls: [call, pending] };
    expect(actorIdsOf(ActorShape.History, record)).toStrictEqual(["emp-7"]);
    expect(rewrittenActors(ActorShape.History, record, map)).toStrictEqual({
      outboundCalls: [kept, pending],
    });
  });

  it("an answer names its actor; a missing or unreadable one is left", () => {
    expect(
      actorIdsOf(ActorShape.PauseAnswer, { decision: "emp-7", actor: { id: "emp-7" } }),
    ).toStrictEqual(["emp-7"]);
    expect(rewrittenActors(ActorShape.PauseAnswer, { decision: "emp-7" }, map)).toStrictEqual({
      decision: "emp-7",
    });
    expect(rewrittenActors(ActorShape.PauseAnswer, { actor: "emp-7" }, map)).toStrictEqual({
      actor: "emp-7",
    });
    expect(rewrittenActors(ActorShape.PauseAnswer, null, map)).toBeNull();
    expect(actorIdsOf(ActorShape.PauseAnswer, { actor: undefined })).toStrictEqual([]);
  });

  it("an answer record names actor, assignees and trail", () => {
    const record = {
      actor: { id: "emp-7" },
      assignees: ["emp-7"],
      trail: [entry],
      decision: { by: "emp-7" },
    };
    const out = rewrittenActors(ActorShape.AnswerRecord, record, map) as typeof record;
    expect(out.actor).toStrictEqual({ id: "anon-1" });
    expect(out.assignees).toStrictEqual(["anon-1"]);
    expect(out.decision).toStrictEqual({ by: "emp-7" });
    expect(actorIdsOf(ActorShape.AnswerRecord, record)).toStrictEqual(["emp-7", "x"]);
  });

  it("a paused run names its pending pauses' assignees and trails", () => {
    const run = {
      pending: [{ assignees: ["emp-7"], trail: [entry] }, { trail: [] }],
      approvals: [{ by: "emp-7" }],
    };
    const out = rewrittenActors(ActorShape.PausedRun, run, map) as {
      pending: { assignees?: string[] }[];
    };
    expect(out.pending[0]?.assignees).toStrictEqual(["anon-1"]);
    expect(out.pending[1]).toStrictEqual({ trail: [] });
    expect(actorIdsOf(ActorShape.PausedRun, run)).toStrictEqual(["emp-7", "x"]);
  });

  it("notices name actor, assignees and previous assignees; a non-list is left", () => {
    const notices = [
      {
        kind: "reassigned",
        previousAssignees: ["emp-7"],
        assignees: ["emp-8"],
        actor: { id: "emp-7" },
      },
    ];
    expect(rewrittenActors(ActorShape.Notices, notices, map)).toStrictEqual([
      {
        kind: "reassigned",
        previousAssignees: ["anon-1"],
        assignees: ["emp-8"],
        actor: { id: "anon-1" },
      },
    ]);
    expect(rewrittenActors(ActorShape.Notices, "x", map)).toBe("x");
  });

  it("a history record names the pauses of the execution and of its children", () => {
    const record: {
      pauses: { actor?: unknown }[];
      children: { pauses?: unknown[]; other?: number }[];
      steps: { actor?: unknown }[];
    } = {
      pauses: [{ actor: { id: "emp-7" } }],
      children: [{ pauses: [{ assignees: ["emp-7"] }] }, { other: 1 }],
      steps: [{ actor: { id: "emp-7" } }],
    };
    const out = rewrittenActors(ActorShape.History, record, map) as typeof record;
    expect(out.pauses[0]?.actor).toStrictEqual({ id: "anon-1" });
    expect(out.children[0]?.pauses?.[0]).toStrictEqual({ assignees: ["anon-1"] });
    expect(out.steps[0]?.actor).toStrictEqual({ id: "emp-7" });
    expect(actorIdsOf(ActorShape.History, record)).toStrictEqual(["emp-7"]);
  });

  it("a history's children are walked at every depth", () => {
    const leaf = { pauses: [{ actor: { id: "emp-7" } }], children: [] };
    const deep = {
      pauses: [],
      children: [{ pauses: [], children: [{ pauses: [], children: [leaf] }] }],
    };
    expect(actorIdsOf(ActorShape.History, deep)).toStrictEqual(["emp-7"]);
    expect(JSON.stringify(rewrittenActors(ActorShape.History, deep, map))).not.toContain("emp-7");
  });

  it("#1529: a history's operator directives name who steered — at the root and in a child — and nothing else of a directive", () => {
    const record = {
      steers: [
        { steerId: "emp-7", status: "pending", actor: { id: "emp-7", orgId: "acme" } },
        { steerId: "s-2", status: "consumed", consumedBy: "emp-7" },
      ],
      children: [{ steers: [{ steerId: "s-3", actor: { id: "emp-7" } }] }],
    };
    const out = rewrittenActors(ActorShape.History, record, map) as typeof record;
    expect(out.steers[0]).toStrictEqual({
      steerId: "emp-7",
      status: "pending",
      actor: { id: "anon-1", orgId: "acme!" },
    });
    expect(out.steers[1]).toStrictEqual(record.steers[1]);
    expect(out.children[0]?.steers[0]?.actor).toStrictEqual({ id: "anon-1" });
    expect(actorIdsOf(ActorShape.History, record)).toStrictEqual(["emp-7"]);
  });
});
