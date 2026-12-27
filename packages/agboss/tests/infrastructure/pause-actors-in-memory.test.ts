/**
 * #1471 — the in-memory pause store's actor rows and erasure, on rows of the test's own: the tenant's pauses and
 * mailboxes rewritten and counted as the SQLite actor index counts them, the mailboxes of one pause, the guard, and the
 * erasure of the pauses of a scope's trees and of the paused runs of its threads.
 */
import { describe, expect, it } from "vitest";
import { ActorGuard, anonymisingMap } from "../../src/core/actors/actor-guard.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryActors } from "../../src/infrastructure/in-memory-actors.js";
import { erasedPauses } from "../../src/infrastructure/in-memory-pause-erase.js";
import {
  anonymised,
  dereferenced,
  guarded,
  mailboxesOf,
} from "../../src/infrastructure/in-memory-pause-actors.js";
import type { StoredMailbox } from "../../src/infrastructure/pause-mailboxes.js";
import { PauseNoticeKind } from "../../src/infrastructure/pause-notices.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const ring = {
  lookupHashesOf: (_tenantId: string, id: string) => [`h:${id}`],
  orgPseudonymOf: (_tenantId: string, org: string) => `anon-org:${org}`,
  keyChecks: () => ["k"],
};
const map = anonymisingMap(ring, "t", { id: "emp-7", pseudonym: "anon:1", anonymiseOrgId: false });
const at = { tenantId: "t", actorId: "emp-7" };

const pause = (tenantId: string, over: object = {}) =>
  ({ pause: { tenantId, assignees: [], ...over } }) as never;
const box = (tenantId: string, pauseId: string, notices: object[]) =>
  ({ tenantId, pauseId, notices }) as never;

describe("#1471: the in-memory pauses and mailboxes of an actor", () => {
  it("rewrites the tenant's pauses that name the actor, counts those that named it, leaves the others", () => {
    const pauses = new Map<string, unknown>([
      ["a", pause("t", { assignees: ["emp-7"] })],
      ["b", pause("t", { assignees: ["emp-8"] })],
      ["c", pause("other", { assignees: ["emp-7"] })],
      ["d", pause("t", { assignees: [], answer: { actor: { id: "emp-7" } } })],
      ["e", pause("t", { assignees: [], answer: { actor: { id: "emp-8" } } })],
    ]);
    const kept = pauses.get("c");
    const unchanged = [pauses.get("b"), pauses.get("e")];
    expect(anonymised({ pauses: pauses as never, mailboxes: new Map() }, at, map)).toEqual({
      pauses: 2,
      mailboxes: 0,
    });
    expect(pauses.get("b")).toBe(unchanged[0]);
    expect(pauses.get("a")).toStrictEqual(pause("t", { assignees: ["anon:1"] }));
    expect(pauses.get("c")).toBe(kept);
    expect(pauses.get("d")).toEqual(
      pause("t", { assignees: [], answer: { actor: { id: "anon:1" } } }),
    );
    expect(pauses.get("e")).toEqual(
      pause("t", { assignees: [], answer: { actor: { id: "emp-8" } } }),
    );
  });

  it("an organisation-only pass changes rows and counts none: they no longer name the raw id", () => {
    const pauses = new Map<string, unknown>([
      ["a", pause("t", { assignees: [], answer: { actor: { id: "anon:1", orgId: "acme" } } })],
    ]);
    const orgMap = anonymisingMap(ring, "t", {
      id: "emp-7",
      pseudonym: "anon:1",
      anonymiseOrgId: true,
    });
    expect(anonymised({ pauses: pauses as never, mailboxes: new Map() }, at, orgMap).pauses).toBe(
      0,
    );
    expect(pauses.get("a")).toEqual(
      pause("t", { assignees: [], answer: { actor: { id: "anon:1", orgId: "anon-org:acme" } } }),
    );
  });

  it("rewrites the tenant's mailboxes, counts those that named the actor, keeps their other fields", () => {
    const mailboxes = new Map<string, unknown>([
      ["a", box("t", "p1", [{ actor: { id: "emp-7" } }])],
      ["b", box("t", "p2", [{ actor: { id: "emp-8" } }])],
      ["c", box("other", "p3", [{ actor: { id: "emp-7" } }])],
      ["d", box("t", "p4", [{ assignees: ["emp-7", "emp-7"] }])],
    ]);
    const untouched = mailboxes.get("c");
    const plain = mailboxes.get("b");
    expect(anonymised({ pauses: new Map(), mailboxes: mailboxes as never }, at, map)).toEqual({
      pauses: 0,
      mailboxes: 2,
    });
    expect(mailboxes.get("a")).toEqual(box("t", "p1", [{ actor: { id: "anon:1" } }]));
    expect(mailboxes.get("d")).toEqual(box("t", "p4", [{ assignees: ["anon:1", "anon:1"] }]));
    expect(mailboxes.get("c")).toBe(untouched);
    expect(mailboxes.get("b")).toBe(plain);
  });

  it("an organisation-only pass changes a mailbox and counts none", () => {
    const mailboxes = new Map<string, unknown>([
      ["a", box("t", "p1", [{ actor: { id: "anon:1", orgId: "acme" } }])],
    ]);
    const orgMap = anonymisingMap(ring, "t", {
      id: "emp-7",
      pseudonym: "anon:1",
      anonymiseOrgId: true,
    });
    expect(
      anonymised({ pauses: new Map(), mailboxes: mailboxes as never }, at, orgMap).mailboxes,
    ).toBe(0);
    expect(mailboxes.get("a")).toEqual(
      box("t", "p1", [{ actor: { id: "anon:1", orgId: "anon-org:acme" } }]),
    );
  });

  it("finds the mailboxes of one pause of one tenant", () => {
    const mailboxes = new Map<string, unknown>([
      ["a", box("t", "p1", [])],
      ["b", box("t", "p2", [])],
      ["c", box("other", "p1", [])],
    ]);
    expect(mailboxesOf(mailboxes as never, "t", "p1")).toEqual([box("t", "p1", [])]);
    expect(mailboxesOf(mailboxes as never, "t", "none")).toEqual([]);
    expect(mailboxesOf(mailboxes as never, "none", "p1")).toEqual([]);
  });

  it("dereferenced strips erased references only from matching tenant and pause mailboxes and leaves untouched rows intact", () => {
    const atDate = new Date("2026-01-05T10:00:00.000Z");
    const notice = (previousExternalRef: string) => ({
      seq: 1,
      kind: PauseNoticeKind.Reassigned,
      writtenAt: atDate,
      previousExternalRef,
    });
    const makeBox = (
      tenantId: string,
      pauseId: string,
      notices: StoredMailbox["notices"],
    ): StoredMailbox => ({
      tenantId,
      pauseId,
      recipient: "r-1",
      notices,
      delivered: 0,
      attempts: 0,
      nextAttemptAt: atDate,
      isDead: false,
    });
    const hit = makeBox("t", "p1", [notice("secret-ref"), notice("keep")]);
    const sameTenantOtherPause = makeBox("t", "p2", [notice("secret-ref")]);
    const otherTenantSamePause = makeBox("other", "p1", [notice("secret-ref")]);
    const mailboxes = new Map<string, StoredMailbox>([
      ["hit", hit],
      ["sameTenantOtherPause", sameTenantOtherPause],
      ["otherTenantSamePause", otherTenantSamePause],
    ]);
    const before = { ...pauseOf("p1"), tenantId: "t", externalRef: "secret-ref" };
    const kept = { ...pauseOf("p1"), tenantId: "t" };

    expect(dereferenced(mailboxes, before, before)).toBe(before);
    expect(mailboxes.get("hit")).toBe(hit);

    expect(dereferenced(mailboxes, before, kept)).toBe(kept);
    expect(mailboxes.get("hit")).toStrictEqual({
      ...hit,
      notices: [{ seq: 1, kind: PauseNoticeKind.Reassigned, writtenAt: atDate }, notice("keep")],
    });
    expect(mailboxes.get("sameTenantOtherPause")).toBe(sameTenantOtherPause);
    expect(mailboxes.get("otherTenantSamePause")).toBe(otherTenantSamePause);
  });

  it("keeps an anonymised actor out of a mailbox written afterwards", () => {
    const book = new InMemoryActors();
    book.record("t", [
      { lookupHash: "h:emp-7", pseudonym: "anon:1", anonymiseOrgId: false, keyChecks: ["k"] },
    ]);
    const guard = new ActorGuard(book, () => ring);
    expect(guarded(guard, box("t", "p1", [{ actor: { id: "emp-7" } }]))).toEqual(
      box("t", "p1", [{ actor: { id: "anon:1" } }]),
    );
  });
});

describe("#1471: the in-memory pause store's erasure", () => {
  const rooted = (tenantId: string, rootExecutionId: string) =>
    ({ tenantId, rootExecutionId }) as never;
  const parts = () => {
    const removed: unknown[][] = [];
    const asked: { tenantId: string; threads: string[] }[] = [];
    return {
      removed,
      asked,
      parts: {
        pauses: () => [rooted("t", "r1"), rooted("t", "r2"), rooted("t", "r3"), rooted("o", "r1")],
        book: { remove: (pauses: unknown[]) => void removed.push(pauses) },
        runs: (tenantId: string, isIn: (threadId: string) => boolean) => {
          asked.push({ tenantId, threads: ["th1", "th2", "th3"].filter(isIn) });
          return 7;
        },
      },
    };
  };
  const target = (scope: ErasureScope) => ({
    scope,
    keys: () => Promise.resolve({ roots: ["r1", "r3"], threads: ["th1"] }),
  });

  it("an owner's scope takes the pauses of its trees and the runs of its threads, in its tenant", async () => {
    const made = parts();
    const report = await erasedPauses(
      target({ kind: ErasureKind.Owner, tenantId: "t", ownerId: "u" }),
      made.parts as never,
    );
    expect(report).toEqual({
      erased: { pauses: 2, pause_notices: 2, paused_executions: 7 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(made.removed).toEqual([[rooted("t", "r1"), rooted("t", "r3")]]);
    expect(made.asked).toEqual([{ tenantId: "t", threads: ["th1"] }]);
  });

  it("a tenant's scope takes every pause and every run of the tenant, without asking for keys", async () => {
    const made = parts();
    const report = await erasedPauses(
      {
        scope: { kind: ErasureKind.Tenant, tenantId: "t" },
        keys: () => Promise.reject(new Error("a tenant needs no keys")),
      },
      made.parts as never,
    );
    expect(report.erased).toEqual({ pauses: 3, pause_notices: 3, paused_executions: 7 });
    expect(made.asked).toEqual([{ tenantId: "t", threads: ["th1", "th2", "th3"] }]);
  });
});
