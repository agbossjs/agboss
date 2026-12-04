/**
 * #1471 (ADR-0037) — what the engine asks of a store and of a request: the guards that tell a store by what it can do,
 * the keys of a block and of a selector, which start a block refuses, and which job is the request's.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureKind,
  ErasureStatus,
  blockKeyOf,
  blocksStart,
  isActorKeyBound,
  isActorPauseSource,
  isAnonymisable,
  isErasable,
  isReaching,
  isRequestedJob,
  isScrubbable,
  isUnfinishedErasure,
  lookupHashesOfOpen,
  scopeHas,
  selectorKeyOf,
  withoutSeal,
  type ActorOpen,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";

const guards = {
  isErasable: ["eraseData", isErasable],
  isAnonymisable: ["anonymiseActor", isAnonymisable],
  isActorPauseSource: ["openPausesOf", isActorPauseSource],
  isScrubbable: ["scrubStorage", isScrubbable],
  isActorKeyBound: ["bindActorKeyring", isActorKeyBound],
  isReaching: ["reachOfScope", isReaching],
} as const;

describe.each(Object.entries(guards))("#1471: %s", (_name, [method, guard]) => {
  it("is true for an object with the method, and for nothing else", () => {
    const method_ = () => undefined;
    expect(guard({ [method]: method_ })).toBe(true);
    expect(guard({ [method]: "not a function" })).toBe(false);
    expect(guard({ [method]: undefined })).toBe(false);
    expect(guard({})).toBe(false);
    expect(guard({ other: method_ })).toBe(false);
    expect(guard(null)).toBe(false);
    expect(guard(undefined)).toBe(false);
    expect(guard("text")).toBe(false);
    expect(guard(7)).toBe(false);
    expect(guard(Object.assign(() => undefined, { [method]: method_ }))).toBe(false);
  });
});

const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "acme" };
const owner: ErasureScope = { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" };
const thread: ErasureScope = { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t-1" };

describe("#1471: the block and the selector of a request", () => {
  it("a block key names the tenant, the kind and only the key of its own kind", () => {
    expect(blockKeyOf(tenant)).toBe('["acme","tenant","",""]');
    expect(blockKeyOf(owner)).toBe('["acme","owner","u-1",""]');
    expect(blockKeyOf(thread)).toBe('["acme","thread","","t-1"]');
  });

  it("an actor's selector is told by its lookup hash, any other by its block key", () => {
    expect(selectorKeyOf({ kind: ErasureKind.Actor, tenantId: "acme", lookupHash: "h-1" })).toBe(
      '["acme","actor","h-1"]',
    );
    expect(selectorKeyOf(owner)).toBe(blockKeyOf(owner));
    expect(selectorKeyOf(tenant)).toBe(blockKeyOf(tenant));
  });

  it("refuses the starts of its own tenant that carry its keys, and no other", () => {
    expect(blocksStart(tenant, { tenantId: "acme" })).toBe(true);
    expect(blocksStart(tenant, { tenantId: "other" })).toBe(false);
    expect(blocksStart(owner, { tenantId: "acme", ownerId: "u-1" })).toBe(true);
    expect(blocksStart(owner, { tenantId: "acme", ownerId: "u-2" })).toBe(false);
    expect(blocksStart(owner, { tenantId: "acme", threadId: "t-1" })).toBe(false);
    expect(blocksStart(owner, { tenantId: "other", ownerId: "u-1" })).toBe(false);
    expect(blocksStart(thread, { tenantId: "acme", threadId: "t-1" })).toBe(true);
    expect(blocksStart(thread, { tenantId: "acme", threadId: "t-2" })).toBe(false);
    expect(blocksStart(thread, { tenantId: "acme", ownerId: "u-1" })).toBe(false);
    expect(scopeHas(owner, { tenantId: "acme", ownerId: "u-1", threadId: "t-9" })).toBe(true);
    expect(scopeHas(thread, { tenantId: "acme", ownerId: "u-1" })).toBe(false);
  });

  it("only a job that is neither completed nor called off is unfinished", () => {
    expect(isUnfinishedErasure(ErasureStatus.Blocked)).toBe(true);
    expect(isUnfinishedErasure(ErasureStatus.Erasing)).toBe(true);
    expect(isUnfinishedErasure(ErasureStatus.Completed)).toBe(false);
    expect(isUnfinishedErasure(ErasureStatus.Cancelled)).toBe(false);
  });
});

const job = (selector: ErasureJob["selector"], sealedActorId?: string): ErasureJob => ({
  jobId: "j-1",
  selector,
  status: ErasureStatus.Blocked,
  options: "{}",
  state: "{}",
  createdAt: 1,
  epoch: 1,
  ...(sealedActorId === undefined ? {} : { sealedActorId }),
});

const rewrite = (lookupHash: string) => ({
  lookupHash,
  pseudonym: "actor-x",
  anonymiseOrgId: false,
  keyChecks: ["k"],
});

const actorOpen: ActorOpen = {
  sealedActorId: "sealed",
  rewrites: [rewrite("h-new"), rewrite("h-old")],
};

describe("#1471: whose a job is", () => {
  it("wipes the seal of a job, and gives a job without one back as it is", () => {
    const sealed = job({ kind: ErasureKind.Actor, tenantId: "acme", lookupHash: "h" }, "sealed");
    expect(withoutSeal(sealed)).toStrictEqual(
      job({ kind: ErasureKind.Actor, tenantId: "acme", lookupHash: "h" }),
    );
    expect("sealedActorId" in withoutSeal(sealed)).toBe(false);
    const plain = job(owner);
    expect(withoutSeal(plain)).toBe(plain);
  });

  it("lists the lookup hashes of every key of an actor request", () => {
    expect(lookupHashesOfOpen(actorOpen)).toStrictEqual(["h-new", "h-old"]);
  });

  it("an actor's job is the request's under any of its lookup hashes in the same tenant", () => {
    const request: ErasureOpen = {
      jobId: "j-2",
      selector: { kind: ErasureKind.Actor, tenantId: "acme", lookupHash: "h-new" },
      options: "{}",
      actor: actorOpen,
    };
    const under = (tenantId: string, lookupHash: string) =>
      job({ kind: ErasureKind.Actor, tenantId, lookupHash });
    expect(isRequestedJob(under("acme", "h-new"), request)).toBe(true);
    expect(isRequestedJob(under("acme", "h-old"), request)).toBe(true);
    expect(isRequestedJob(under("acme", "h-other"), request)).toBe(false);
    expect(isRequestedJob(under("other", "h-new"), request)).toBe(false);
    expect(isRequestedJob(job(owner), request)).toBe(false);
  });

  it("any other job is the request's by its selector", () => {
    const request = (selector: ErasureScope): ErasureOpen => ({
      jobId: "j-3",
      selector,
      options: "{}",
    });
    expect(isRequestedJob(job(owner), request(owner))).toBe(true);
    expect(isRequestedJob(job(owner), request(thread))).toBe(false);
    expect(isRequestedJob(job(tenant), request(tenant))).toBe(true);
    expect(
      isRequestedJob(
        job({ kind: ErasureKind.Actor, tenantId: "acme", lookupHash: "h" }),
        request(owner),
      ),
    ).toBe(false);
  });
});
