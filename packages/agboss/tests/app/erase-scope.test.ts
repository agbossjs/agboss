/**
 * #1471 (ADR-0037) — the scope of an erasure request and what it reaches: `scopeOf`, `selectorText`, the trees a
 * scope names (`treesOf`, `keysOf`, `census`) on the in-memory lease store, paged, and the census text.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureBlockedByPausesError,
  ErasureCannotCancelError,
  ErasureError,
  ErasureNoKeyError,
  ErasureUnknownJobError,
  SAMPLE,
  assertOneSelector,
  census,
  keysOf,
  scopeOf,
  selectorText,
  treesOf,
  type TreeSources,
} from "../../src/app/erase-scope.js";
import type { EraseOptions, EraseSelection, ProvenanceEntry } from "../../src/app/erase-types.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ErasureKind,
  type ErasureReach,
  type ErasureScope,
  type ScopedTreePage,
} from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";

const context = applicationContextOf({
  name: "scope-application",
  version: "1.0.0",
  instanceId: "instance-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

/** A lease store that gives its pages two trees at a time and remembers what it was asked. */
class PagedLeases extends InMemoryExecutionLeaseRepository {
  readonly asked: { after: string | undefined; limit: number }[] = [];

  override async treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    this.asked.push({ after: page.after, limit: page.limit });
    const all = (await super.treesOfScope(scope, { limit: 1000 })).items;
    const from = page.after === undefined ? 0 : Number(page.after);
    const items = all.slice(from, from + 2);
    return from + 2 < all.length ? { items, next: String(from + 2) } : { items };
  }
}

const leasesWith = (): PagedLeases =>
  new PagedLeases(storeClockOf(new VirtualClock()), context, new InMemoryDatabase());

const claim = (
  leases: InMemoryExecutionLeaseRepository,
  executionId: string,
  keys: { ownerId?: string; threadId?: string; tenantId?: string } = {},
) => leases.claimExecutionId({ executionId, tenantId: keys.tenantId ?? "default", ...keys });

const owner = (ownerId: string, tenantId = "default"): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId,
  ownerId,
});
const thread = (threadId: string, tenantId = "default"): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId,
  threadId,
});
const tenant = (tenantId = "default"): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });

type Selection = Parameters<typeof scopeOf>[0];
/** A selection a caller outside the types could hand over. */
const selectionOf = (json: string): Selection => JSON.parse(json) as Selection;

const idsOf = async (sources: TreeSources, scope: ErasureScope): Promise<string[]> => {
  const found: string[] = [];
  for await (const page of treesOf(sources, scope))
    for (const tree of page) found.push(tree.rootExecutionId);
  return found;
};

describe("#1471: the errors of a request", () => {
  it("carry their stable codes", () => {
    expect(ErasureError.code).toBe("erasure.refused");
    expect(ErasureCannotCancelError.code).toBe("erasure.cannot-cancel");
    expect(ErasureUnknownJobError.code).toBe("erasure.unknown-job");
    expect(ErasureNoKeyError.code).toBe("erasure.no-anonymisation-key");
    expect(ErasureBlockedByPausesError.code).toBe("erasure.blocked-by-open-pauses");
  });

  it("a refusal for open pauses counts them, names none in its text and keeps their ids", () => {
    const one = new ErasureBlockedByPausesError(["p-1"]);
    expect(one.pauseIds).toStrictEqual(["p-1"]);
    expect(one.message).toBe(
      "1 open pause names this actor as the one assignee: reassign them (app.reassignPause) or pass reassignOpenPausesTo — nothing was changed",
    );
    const two = new ErasureBlockedByPausesError(["p-1", "p-2"]);
    expect(two.message).toBe(
      "2 open pauses name this actor as the one assignee: reassign them (app.reassignPause) or pass reassignOpenPausesTo — nothing was changed",
    );
  });
});

describe("#1471: the scope a selection names", () => {
  it("a tenant by default, an owner or a thread when named, the tenant as given", () => {
    expect(scopeOf({})).toStrictEqual({ kind: ErasureKind.Tenant, tenantId: "default" });
    expect(scopeOf({ tenantId: "acme" })).toStrictEqual({
      kind: ErasureKind.Tenant,
      tenantId: "acme",
    });
    expect(scopeOf({ ownerId: "u-1" })).toStrictEqual(owner("u-1"));
    expect(scopeOf({ tenantId: "acme", threadId: "t-1" })).toStrictEqual(thread("t-1", "acme"));
  });

  it("#1626 G3: a request names one selector, and no option that its selector does not read", () => {
    const asked = (json: string, options: EraseOptions = {}) => {
      assertOneSelector(JSON.parse(json) as EraseSelection, options);
    };
    for (const both of [
      '{"ownerId":"u-1","threadId":"t-1"}',
      '{"ownerId":"u-1","actorId":"a-1"}',
      '{"threadId":"t-1","actorId":"a-1"}',
      '{"ownerId":"u-1","threadId":"t-1","actorId":"a-1"}',
    ])
      expect(() => {
        asked(both);
      }).toThrow("erase an owner, a thread or an actor, one of them: they are three selectors");
    for (const options of [{ anonymiseOrgId: true }, { reassignOpenPausesTo: "boss" }])
      for (const other of ['{"tenantId":"acme"}', '{"ownerId":"u-1"}', '{"threadId":"t-1"}'])
        expect(() => {
          asked(other, options);
        }).toThrow("anonymiseOrgId and reassignOpenPausesTo are an actor request's");
    asked('{"actorId":"a-1"}', { anonymiseOrgId: true, reassignOpenPausesTo: "boss" });
    asked('{"ownerId":"u-1"}', { anonymiseOrgId: false });
    for (const one of ["{}", '{"tenantId":"acme"}', '{"threadId":"t-1"}']) asked(one);
  });

  it("refuses a key that is no text", () => {
    expect(() => scopeOf({ ownerId: "" })).toThrow("ownerId is a non-empty text");
    expect(() => scopeOf({ threadId: "" })).toThrow("threadId is a non-empty text");
    expect(() => scopeOf({ tenantId: "" })).toThrow("tenantId is a non-empty text");
    expect(() => scopeOf(selectionOf('{"ownerId":7}'))).toThrow("ownerId is a non-empty text");
    expect(() => scopeOf(selectionOf('{"tenantId":7}'))).toThrow("tenantId is a non-empty text");
  });

  it("says its selector as the flags an operator types", () => {
    expect(selectorText(tenant("acme"))).toBe("--tenant acme");
    expect(selectorText(owner("u-1", "acme"))).toBe("--tenant acme --owner u-1");
    expect(selectorText(thread("t-1", "acme"))).toBe("--tenant acme --thread t-1");
  });
});

describe("#1471: the trees of a scope", () => {
  it("are paged from the fence rows, page after page, 500 at a time", async () => {
    const leases = leasesWith();
    for (const id of ["a", "b", "c", "d", "e"]) await claim(leases, id, { ownerId: "u-1" });
    await claim(leases, "x", { ownerId: "u-2" });
    expect(await idsOf({ leases }, owner("u-1"))).toStrictEqual(["a", "b", "c", "d", "e"]);
    expect(leases.asked).toStrictEqual([
      { after: undefined, limit: 500 },
      { after: "2", limit: 500 },
      { after: "4", limit: 500 },
    ]);
  });

  it("an owner's and a thread's include the runs the record store ties to them, once", async () => {
    const leases = leasesWith();
    await claim(leases, "a", { ownerId: "u-1", threadId: "t-1" });
    await claim(leases, "late");
    const asked: { after: string | undefined; limit: number }[] = [];
    const reach: ErasureReach = {
      reachOfScope(_scope, page) {
        asked.push({ after: page.after, limit: page.limit });
        return Promise.resolve(
          page.after === undefined
            ? {
                items: [
                  { runId: "a", threadId: "t-1", ownerId: "u-1" },
                  { runId: "late", threadId: "t-9", ownerId: "u-1" },
                ],
                next: "page-2",
              }
            : { items: [{ runId: "late-2", threadId: "t-8" }] },
        );
      },
    };
    const found = [];
    for await (const page of treesOf({ leases, reach }, owner("u-1"))) found.push(...page);
    expect(found.slice(1)).toStrictEqual([
      {
        tenantId: "default",
        rootExecutionId: "late",
        threadId: "t-9",
        ownerId: "u-1",
        isCancelRequested: false,
        isErased: false,
      },
      {
        tenantId: "default",
        rootExecutionId: "late-2",
        threadId: "t-8",
        isCancelRequested: false,
        isErased: false,
      },
    ]);
    expect(found.map((tree) => tree.rootExecutionId)).toStrictEqual(["a", "late", "late-2"]);
    expect(asked).toStrictEqual([
      { after: undefined, limit: 500 },
      { after: "page-2", limit: 500 },
    ]);
  });

  it("a page of reach with nothing new yields nothing, and a tenant asks no reach", async () => {
    const leases = leasesWith();
    await claim(leases, "a", { ownerId: "u-1" });
    let calls = 0;
    const reach: ErasureReach = {
      reachOfScope() {
        calls += 1;
        return Promise.resolve({ items: [{ runId: "a", threadId: "t-1" }] });
      },
    };
    const pages: number[] = [];
    for await (const page of treesOf({ leases, reach }, owner("u-1"))) pages.push(page.length);
    expect(pages).toStrictEqual([1]);
    expect(calls).toBe(1);
    for await (const page of treesOf({ leases, reach }, tenant())) pages.push(page.length);
    expect(pages).toStrictEqual([1, 1]);
    expect(calls).toBe(1);
  });

  it("keysOf gives the roots and the threads, the thread of a thread scope included and none twice", async () => {
    const leases = leasesWith();
    await claim(leases, "a", { ownerId: "u-1", threadId: "t-1" });
    await claim(leases, "b", { ownerId: "u-1", threadId: "t-1" });
    await claim(leases, "c", { ownerId: "u-1", threadId: "t-2" });
    await claim(leases, "d", { ownerId: "u-1" });
    expect(await keysOf({ leases }, owner("u-1"))).toStrictEqual({
      roots: ["a", "b", "c", "d"],
      threads: ["t-1", "t-2"],
    });
    expect(await keysOf({ leases }, thread("t-1"))).toStrictEqual({
      roots: ["a", "b"],
      threads: ["t-1"],
    });
    expect(await keysOf({ leases }, thread("t-none"))).toStrictEqual({
      roots: [],
      threads: ["t-none"],
    });
    expect(await keysOf({ leases }, owner("u-none"))).toStrictEqual({ roots: [], threads: [] });
  });
});

describe("#1471: the census of a request", () => {
  it("counts the trees, samples at most 100 of them and says each execution and thread once to the sink", async () => {
    const leases = leasesWith();
    const total = SAMPLE + 5;
    for (let i = 0; i < total; i += 1)
      await claim(leases, `e-${String(i).padStart(3, "0")}`, {
        ownerId: "u-1",
        threadId: i < 3 ? "t-shared" : `t-${String(i)}`,
      });
    const told: ProvenanceEntry[] = [];
    const found = await census({ leases }, owner("u-1"), (entry) => {
      told.push(entry);
    });
    expect(found.total).toBe(total);
    expect(found.executions).toHaveLength(SAMPLE);
    expect(found.executions[0]).toBe("e-000");
    expect(found.executions[SAMPLE - 1]).toBe("e-099");
    expect(found.threads.size).toBe(total - 2);
    expect(told.filter((entry) => entry.kind === "execution")).toHaveLength(total);
    expect(told.filter((entry) => entry.kind === "thread")).toHaveLength(total - 2);
    expect(told.slice(0, 4)).toStrictEqual([
      { kind: "execution", tenantId: "default", id: "e-000" },
      { kind: "thread", tenantId: "default", id: "t-shared" },
      { kind: "execution", tenantId: "default", id: "e-001" },
      { kind: "execution", tenantId: "default", id: "e-002" },
    ]);
  });

  it("a tree with no thread is counted and adds no thread", async () => {
    const leases = leasesWith();
    await claim(leases, "a", { ownerId: "u-1" });
    const told: ProvenanceEntry[] = [];
    const found = await census({ leases }, owner("u-1"), (entry) => {
      told.push(entry);
    });
    expect(found.total).toBe(1);
    expect(found.threads.size).toBe(0);
    expect(told).toStrictEqual([{ kind: "execution", tenantId: "default", id: "a" }]);
  });

  it("says how many trees of the tenant an owner or a thread cannot name, and none for a tenant", async () => {
    const leases = leasesWith();
    await claim(leases, "mine", { ownerId: "u-1", threadId: "t-1" });
    await claim(leases, "no-owner", { threadId: "t-2" });
    await claim(leases, "no-thread", { ownerId: "u-2" });
    await claim(leases, "owner-only", { ownerId: "u-3" });
    await claim(leases, "nothing");
    await claim(leases, "elsewhere", { tenantId: "other" });
    expect((await census({ leases }, owner("u-1"))).notSelected).toBe(2);
    expect((await census({ leases }, thread("t-1"))).notSelected).toBe(3);
    expect((await census({ leases }, tenant())).notSelected).toBe(0);
  });

  it("a tenant's census reads the trees once, an owner's twice: the second look is for the trees no key names", async () => {
    const leases = leasesWith();
    await claim(leases, "a", { ownerId: "u-1" });
    await census({ leases }, tenant());
    expect(leases.asked).toHaveLength(1);
    await census({ leases }, owner("u-1"));
    expect(leases.asked).toHaveLength(3);
  });

  it("a tree the record store ties to the selector is selected, not counted", async () => {
    const leases = leasesWith();
    await claim(leases, "late");
    await claim(leases, "never");
    const reach: ErasureReach = {
      reachOfScope: () =>
        Promise.resolve({ items: [{ runId: "late", threadId: "t-1", ownerId: "u-1" }] }),
    };
    const found = await census({ leases, reach }, owner("u-1"));
    expect(found.total).toBe(1);
    expect(found.notSelected).toBe(1);
    expect(found.executions).toStrictEqual(["late"]);
  });
});
