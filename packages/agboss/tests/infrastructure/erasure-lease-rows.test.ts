/**
 * #1471 (ADR-0037) — the erasure rows of the lease store, on the in-memory and the SQLite stores: the keys a claim
 * leaves on a tree, the pages of a scope's trees, the job of a request (its fields, its order, its epoch, its runner's
 * lease), the called-off and abandoned jobs, and the mark that a tree is erased.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureInProgressError,
  EffectErasedError,
  ActorKeyMismatchError,
  ActorKeyMissingError,
} from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureScope,
  type ErasureOpen,
} from "../../src/infrastructure/execution-erasure.js";
import { seconds } from "../../src/units/index.js";
import { BACKENDS, KEY, type ActorBackend } from "../app/erase-actor.fixture.js";

const tenant = (tenantId = "default"): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });
const owner = (ownerId: string, tenantId = "default"): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId,
  ownerId,
});

const idsOf = async (
  backend: ActorBackend,
  scope: ErasureScope,
  page: { after?: string; limit: number } = { limit: 50 },
) => (await backend.leases.treesOfScope(scope, page)).items.map((tree) => tree.rootExecutionId);

const claim = (
  backend: ActorBackend,
  executionId: string,
  keys: { ownerId?: string; threadId?: string; rootExecutionId?: string; tenantId?: string } = {},
) =>
  backend.leases.claimExecutionId({ executionId, tenantId: keys.tenantId ?? "default", ...keys });

const jobOf = (jobId: string, selector: ErasureScope = tenant()): ErasureOpen => ({
  jobId,
  selector,
  options: '{"abandonUndo":false}',
});

describe("#1471: the errors a store raises under an erasure", () => {
  it("carry their codes and say what happened without a payload", () => {
    expect(ErasureInProgressError.code).toBe("execution.erasure-in-progress");
    expect(new ErasureInProgressError().message).toBe(
      "an erasure blocks this start: nothing was started",
    );
    expect(EffectErasedError.code).toBe("idempotency.erased");
    expect(new EffectErasedError().message).toBe(
      "the effect's stored result was erased: it is not run again, and there is no result to replay",
    );
    expect(ActorKeyMismatchError.code).toBe("erasure.actor-key-mismatch");
    expect(new ActorKeyMismatchError().message).toBe(
      "an actor of this tenant was anonymised under a key this instance does not hold: restore it (as previousPiiSecret) or re-key before writing or anonymising again",
    );
    expect(ActorKeyMissingError.code).toBe("erasure.actor-key-missing");
    expect(new ActorKeyMissingError().message).toBe(
      "an actor of this tenant was anonymised and this instance has no anonymisation key to check a write against it: name @DatabaseStorage({ anonymisationSecret }) or piiSecret",
    );
  });
});

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the erasure rows of the lease store (%s)",
  (_name, make) => {
    it("a claim says whether the id is new, puts a child under its root and keeps the first keys of a tree", async () => {
      const backend = make();
      expect(await claim(backend, "root", { ownerId: "u-1" })).toBe(true);
      expect(await claim(backend, "root", { ownerId: "u-1" })).toBe(false);
      expect(await claim(backend, "child", { rootExecutionId: "root", threadId: "t-1" })).toBe(
        true,
      );
      expect(await claim(backend, "child", { rootExecutionId: "root", threadId: "t-1" })).toBe(
        false,
      );
      await claim(backend, "root", { ownerId: "u-2", threadId: "t-2" });
      const [tree] = (await backend.leases.treesOfScope(tenant(), { limit: 5 })).items;
      expect(tree).toStrictEqual({
        tenantId: "default",
        rootExecutionId: "root",
        ownerId: "u-1",
        threadId: "t-1",
        isCancelRequested: false,
        isErased: false,
      });
    });

    it("a claim with neither owner nor thread keeps no row of keys: the tree is found by its id, for a tenant only", async () => {
      const backend = make();
      await claim(backend, "z-bare");
      await claim(backend, "a-bare");
      await claim(backend, "keyed", { ownerId: "u-1" });
      await claim(backend, "elsewhere", { tenantId: "other" });
      expect((await backend.leases.treesOfScope(tenant(), { limit: 10 })).items).toStrictEqual([
        {
          tenantId: "default",
          rootExecutionId: "a-bare",
          isCancelRequested: false,
          isErased: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "keyed",
          ownerId: "u-1",
          isCancelRequested: false,
          isErased: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "z-bare",
          isCancelRequested: false,
          isErased: false,
        },
      ]);
      expect(await idsOf(backend, owner("u-1"))).toStrictEqual(["keyed"]);
      expect(await idsOf(backend, tenant(), { after: "a-bare", limit: 10 })).toStrictEqual([
        "keyed",
        "z-bare",
      ]);
    });

    it("pages a scope's trees by root id: a next page only when more are left", async () => {
      const backend = make();
      for (const id of ["a", "b", "c"]) await claim(backend, id, { ownerId: "u-1" });
      const first = await backend.leases.treesOfScope(owner("u-1"), { limit: 2 });
      expect(first.items.map((tree) => tree.rootExecutionId)).toStrictEqual(["a", "b"]);
      expect(first.next).toBe("b");
      const second = await backend.leases.treesOfScope(owner("u-1"), { limit: 2, after: "b" });
      expect(second.items.map((tree) => tree.rootExecutionId)).toStrictEqual(["c"]);
      expect(second.next).toBeUndefined();
      const exact = await backend.leases.treesOfScope(owner("u-1"), { limit: 3 });
      expect(exact.next).toBeUndefined();
      expect((await backend.leases.treesOfScope(owner("u-1"), { limit: 1 })).next).toBe("a");
      await claim(backend, "d");
      await claim(backend, "e");
      const bare = await backend.leases.treesOfScope(tenant(), { limit: 4 });
      expect(bare.next).toBe("d");
      expect((await backend.leases.treesOfScope(tenant(), { limit: 5 })).next).toBeUndefined();
    });

    it("shows a cancel request and an erasure on the tree, and marks erased once", async () => {
      const backend = make();
      await claim(backend, "a", { ownerId: "u-1", threadId: "t-1" });
      await claim(backend, "b", { ownerId: "u-1" });
      await backend.leases.requestCancel({ tenantId: "default", rootExecutionId: "a" });
      const flags = async () =>
        (await backend.leases.treesOfScope(owner("u-1"), { limit: 5 })).items.map(
          (tree) =>
            `${tree.rootExecutionId}:${String(tree.isCancelRequested)}:${String(tree.isErased)}`,
        );
      expect(await flags()).toStrictEqual(["a:true:false", "b:false:false"]);
      const mark = { tenantId: "default", rootExecutionId: "b", ownerId: "u-1", threadId: "t-9" };
      expect(await backend.leases.markErased(mark)).toBe(true);
      expect(await backend.leases.markErased(mark)).toBe(false);
      expect(await flags()).toStrictEqual(["a:true:false", "b:false:true"]);
      const [, b] = (await backend.leases.treesOfScope(owner("u-1"), { limit: 5 })).items;
      expect(b?.threadId).toBe("t-9");
      expect(b?.ownerId).toBe("u-1");
    });

    it("marking erased never replaces keys a tree has, and gives a tree with none the ones it is marked with", async () => {
      const backend = make();
      await claim(backend, "a", { ownerId: "u-1", threadId: "t-1" });
      await backend.leases.markErased({
        tenantId: "default",
        rootExecutionId: "a",
        ownerId: "u-2",
        threadId: "t-2",
      });
      await backend.leases.markErased({ tenantId: "default", rootExecutionId: "late" });
      const trees = (await backend.leases.treesOfScope(tenant(), { limit: 5 })).items;
      expect(trees.find((tree) => tree.rootExecutionId === "a")).toMatchObject({
        ownerId: "u-1",
        threadId: "t-1",
        isErased: true,
      });
      const bare = await claim(backend, "x");
      expect(bare).toBe(true);
    });

    it("refuses a claim of an erased tree as erased, naming its ids and never a payload", async () => {
      const backend = make();
      await claim(backend, "a", { ownerId: "u-1" });
      await backend.leases.markErased({ tenantId: "default", rootExecutionId: "a" });
      const refused = await claim(backend, "child-1", {
        rootExecutionId: "a",
        ownerId: "u-1",
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ExecutionError.Erased);
      expect(refused).toMatchObject({
        code: "execution.erased",
        details: expect.objectContaining({
          tenantId: "default",
          rootExecutionId: "a",
          leaseExecutionId: "child-1",
          effect: "claimExecutionId",
          scopeKey: "claim",
          token: 0,
        }),
      });
    });

    it("opens a job as a blocked request, or an actor's as one in phase 2, with its options and an empty progress", async () => {
      const backend = make();
      const now = backend.clock.now().getTime();
      const job = await backend.leases.openErasure(jobOf("job-1", owner("u-1")));
      expect(job).toStrictEqual({
        jobId: "job-1",
        selector: owner("u-1"),
        status: ErasureStatus.Blocked,
        options: '{"abandonUndo":false}',
        state: "{}",
        createdAt: now,
        epoch: 0,
      });
      const [rewrite] = KEY.rewritesOf("default", "emp-1", {
        pseudonym: "anon:x",
        anonymiseOrgId: false,
      });
      const actor = await backend.leases.openErasure({
        jobId: "job-2",
        selector: { kind: ErasureKind.Actor, tenantId: "default", lookupHash: rewrite.lookupHash },
        options: "{}",
        actor: { sealedActorId: KEY.seal("emp-1", "job-2"), rewrites: [rewrite] },
      });
      expect(actor.status).toBe(ErasureStatus.Erasing);
      expect(actor.sealedActorId).toBeDefined();
      expect(await backend.leases.erasureJobOf("job-2")).toStrictEqual(actor);
      expect(await backend.leases.erasureJobOf("job-1")).toStrictEqual(job);
      expect(await backend.leases.erasureJobOf("nobody")).toBeUndefined();
    });

    it("a second request for the same selector is the first job while it is unfinished, and a new one after", async () => {
      const backend = make();
      const first = await backend.leases.openErasure(jobOf("job-1", owner("u-1")));
      const again = await backend.leases.openErasure(jobOf("job-2", owner("u-1")));
      expect(again.jobId).toBe("job-1");
      expect((await backend.leases.openErasure(jobOf("job-3", owner("u-2")))).jobId).toBe("job-3");
      const claimed = await backend.leases.claimErasure(first.jobId, seconds(60));
      expect(await backend.leases.finishErasure(claimed ?? first, "{}")).toBe(true);
      expect((await backend.leases.openErasure(jobOf("job-4", owner("u-1")))).jobId).toBe("job-4");
    });

    it("lists the unfinished jobs oldest first and by id when they began together, at most as many as asked", async () => {
      const backend = make();
      await backend.leases.openErasure(jobOf("job-b", owner("u-b")));
      await backend.leases.openErasure(jobOf("job-a", owner("u-a")));
      await backend.clock.advance(seconds(5));
      await backend.leases.openErasure(jobOf("job-0", owner("u-0")));
      const names = async (limit: number) =>
        (await backend.leases.unfinishedErasures(limit)).map((job) => job.jobId);
      expect(await names(10)).toStrictEqual(["job-a", "job-b", "job-0"]);
      expect(await names(2)).toStrictEqual(["job-a", "job-b"]);
      const done = await backend.leases.claimErasure("job-a", seconds(60));
      await backend.leases.finishErasure(done ?? failed(), "{}");
      expect(await names(10)).toStrictEqual(["job-b", "job-0"]);
    });

    it("hands a runner's job to one runner at a time: the lease is over at its last moment, and every claim raises the epoch", async () => {
      const backend = make();
      await backend.leases.openErasure(jobOf("job-1"));
      const first = await backend.leases.claimErasure("job-1", seconds(60));
      expect(first?.epoch).toBe(1);
      expect(await backend.leases.claimErasure("job-1", seconds(60))).toBeUndefined();
      await backend.clock.advance(seconds(59));
      expect(await backend.leases.claimErasure("job-1", seconds(60))).toBeUndefined();
      await backend.clock.advance(seconds(1));
      const second = await backend.leases.claimErasure("job-1", seconds(60));
      expect(second?.epoch).toBe(2);
      expect(await backend.leases.claimErasure("nobody", seconds(60))).toBeUndefined();
    });

    it("a runner that was taken over cannot save, and a finished or called-off job takes nothing more", async () => {
      const backend = make();
      const opened = await backend.leases.openErasure(jobOf("job-1"));
      const first = await backend.leases.claimErasure("job-1", seconds(60));
      const next = { status: ErasureStatus.Erasing, state: '{"cancelled":1}' };
      expect(await backend.leases.saveErasureState(first ?? opened, next, seconds(60))).toBe(true);
      expect((await backend.leases.erasureJobOf("job-1"))?.state).toBe('{"cancelled":1}');
      expect((await backend.leases.erasureJobOf("job-1"))?.status).toBe(ErasureStatus.Erasing);
      await backend.clock.advance(seconds(61));
      const second = await backend.leases.claimErasure("job-1", seconds(60));
      expect(await backend.leases.saveErasureState(first ?? opened, next, seconds(60))).toBe(false);
      expect(await backend.leases.finishErasure(first ?? opened, "{}")).toBe(false);
    });

    it("a finished job keeps its final report and takes nothing more", async () => {
      const backend = make();
      const opened = await backend.leases.openErasure(jobOf("job-1"));
      const next = { status: ErasureStatus.Erasing, state: '{"cancelled":1}' };
      const second = await backend.leases.claimErasure("job-1", seconds(60));
      expect(await backend.leases.finishErasure(second ?? opened, '{"final":true}')).toBe(true);
      expect((await backend.leases.erasureJobOf("job-1"))?.status).toBe(ErasureStatus.Completed);
      expect((await backend.leases.erasureJobOf("job-1"))?.state).toBe('{"final":true}');
      expect(await backend.leases.saveErasureState(second ?? opened, next, seconds(60))).toBe(
        false,
      );
      expect(await backend.leases.finishErasure(second ?? opened, "{}")).toBe(false);
      expect(await backend.leases.claimErasure("job-1", seconds(60))).toBeUndefined();
    });

    it("a called-off job takes nothing more: no save, no finish, no claim", async () => {
      const backend = make();
      const next = { status: ErasureStatus.Erasing, state: '{"cancelled":1}' };
      const cancelled = await backend.leases.openErasure(jobOf("job-2", owner("u-2")));
      const held = await backend.leases.claimErasure("job-2", seconds(60));
      expect((await backend.leases.cancelErasure("job-2")).kind).toBe("cancelled");
      expect(await backend.leases.saveErasureState(held ?? cancelled, next, seconds(60))).toBe(
        false,
      );
      expect(await backend.leases.finishErasure(held ?? cancelled, "{}")).toBe(false);
      expect(await backend.leases.claimErasure("job-2", seconds(60))).toBeUndefined();
    });

    it("calls a blocked request off once, and says why a later one is refused", async () => {
      const backend = make();
      await backend.leases.openErasure(jobOf("job-1", owner("u-1")));
      const outcome = await backend.leases.cancelErasure("job-1");
      expect(outcome.kind).toBe("cancelled");
      if (outcome.kind === "cancelled") {
        expect(outcome.job.status).toBe(ErasureStatus.Cancelled);
        expect(outcome.job.epoch).toBe(1);
      }
      expect((await backend.leases.cancelErasure("job-1")).kind).toBe("cancelled");
      expect(await backend.leases.cancelErasure("nobody")).toStrictEqual({ kind: "unknown" });
      await backend.leases.openErasure(jobOf("job-2", owner("u-2")));
      const claimed = await backend.leases.claimErasure("job-2", seconds(60));
      await backend.leases.saveErasureState(
        claimed ?? failed(),
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(60),
      );
      expect(await backend.leases.cancelErasure("job-2")).toStrictEqual({
        kind: "refused",
        status: ErasureStatus.Erasing,
      });
    });

    it("a tenant's erasure calls off the unfinished actor jobs of that tenant, and no other job or tenant's", async () => {
      const backend = make();
      const actorJob = async (tenantId: string, id: string) => {
        const [rewrite] = KEY.rewritesOf(tenantId, id, {
          pseudonym: `anon:${id}`,
          anonymiseOrgId: false,
        });
        return backend.leases.openErasure({
          jobId: `job-${tenantId}-${id}`,
          selector: { kind: ErasureKind.Actor, tenantId, lookupHash: rewrite.lookupHash },
          options: "{}",
          actor: { sealedActorId: KEY.seal(id, `job-${tenantId}-${id}`), rewrites: [rewrite] },
        });
      };
      await actorJob("acme", "emp-1");
      await actorJob("other", "emp-1");
      await backend.leases.openErasure(jobOf("job-owner", owner("u-1", "acme")));
      await backend.leases.openErasure(jobOf("job-tenant", tenant("acme")));
      const status = async (jobId: string) => (await backend.leases.erasureJobOf(jobId))?.status;
      expect(await status("job-acme-emp-1")).toBe(ErasureStatus.Cancelled);
      expect((await backend.leases.erasureJobOf("job-acme-emp-1"))?.sealedActorId).toBeUndefined();
      expect((await backend.leases.erasureJobOf("job-acme-emp-1"))?.epoch).toBe(1);
      expect(await status("job-other-emp-1")).toBe(ErasureStatus.Erasing);
      expect(await status("job-owner")).toBe(ErasureStatus.Blocked);
      expect(await status("job-tenant")).toBe(ErasureStatus.Blocked);
    });

    it("an owner's request leaves the actor jobs alone", async () => {
      const backend = make();
      const [rewrite] = KEY.rewritesOf("acme", "emp-1", {
        pseudonym: "anon:1",
        anonymiseOrgId: false,
      });
      await backend.leases.openErasure({
        jobId: "job-actor",
        selector: { kind: ErasureKind.Actor, tenantId: "acme", lookupHash: rewrite.lookupHash },
        options: "{}",
        actor: { sealedActorId: KEY.seal("emp-1", "job-actor"), rewrites: [rewrite] },
      });
      await backend.leases.openErasure(jobOf("job-owner", owner("u-1", "acme")));
      expect((await backend.leases.erasureJobOf("job-actor"))?.status).toBe(ErasureStatus.Erasing);
    });
  },
);

function failed(): never {
  throw new Error("expected a value");
}
