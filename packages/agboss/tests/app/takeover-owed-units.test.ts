/** #1878: a death found by an instance that gives the lease back unused is written down, and counted once by the next take that counts. */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { CompensationEntryStatus } from "../../src/flow/compensation.js";
import { GivenUpWhy, keptGivenUpIn } from "../../src/app/lease-abandon.js";
import { reclaimedLease } from "../../src/app/remote/child-takeover.js";
import {
  countedAt,
  isHeldUnread,
  readingLimitReached,
  takeoverLimitReached,
  TakeoverLimitError,
} from "../../src/app/takeover-limit.js";
import {
  deathKindOf,
  isFirstLease,
  oweDeath,
  owedDeathOf,
  owedDeathSettled,
} from "../../src/app/takeover-owed.js";
import { forgottenTakeovers } from "../../src/app/takeover-streak.js";
import { READING } from "../../src/app/takeover-text.js";
import { isHeldUnread as isUnbegunHeldUnread, restedHeld } from "../../src/app/unbegun-takeover.js";
import { undoTakeoverOf } from "../../src/app/undo-takeover.js";
import { unreadOf } from "../../src/app/unread-tree.js";
import { StatusTrigger } from "../../src/turns/index.js";
import { MemorySaver } from "../../src/langchain-adapter/checkpoints.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const ROOT = { tree: TREE, executionId: "root-1" };
const LIMIT = { max: 3 };

const storeOf = () => new InMemoryExecutionTreeRepository(new InMemoryDatabase());

describe("#1878: a death that is owed", () => {
  it("is the last one written down, until it is paid", async () => {
    const trees = storeOf();
    await oweDeath(trees, LIMIT, { ...ROOT, token: 1 });
    await oweDeath(trees, LIMIT, { ...ROOT, token: 2 });

    const owed = await owedDeathOf(trees, ROOT);
    expect(owed).toMatchObject({ token: 2, isSpared: false });
    await owed?.paid();

    expect(await owedDeathOf(trees, ROOT)).toBeUndefined();
    await oweDeath(trees, LIMIT, { ...ROOT, token: 4 });
    expect(await owedDeathOf(trees, ROOT)).toMatchObject({ token: 4 });
  });

  it("is of one execution of the tree", async () => {
    const trees = storeOf();
    await oweDeath(trees, LIMIT, { ...ROOT, token: 1 });

    expect(await owedDeathOf(trees, { tree: TREE, executionId: "child-1" })).toBeUndefined();
  });

  it("is forgotten by a lift", async () => {
    const trees = storeOf();
    await oweDeath(trees, LIMIT, { ...ROOT, token: 1 });
    await forgottenTakeovers(trees, TREE, 1);

    expect(await owedDeathOf(trees, ROOT)).toBeUndefined();
  });

  it("stays spared when an outage explains it to the instance that found it", async () => {
    const trees = storeOf();
    const explains = vi.fn(() => true);
    await oweDeath(trees, { ...LIMIT, outages: { explains } }, { ...ROOT, token: 1 });

    expect(await owedDeathOf(trees, ROOT)).toMatchObject({ token: 1, isSpared: true });
    expect(explains).toHaveBeenCalledWith(["root-1", "root-1"]);
  });

  it("is settled by a move that counts none; not looked for at a first lease or without a limit", async () => {
    const trees = storeOf();
    await oweDeath(trees, LIMIT, { ...ROOT, token: 1 });
    const reads = vi.spyOn(trees, "findByIdInTree");
    type Parts = Parameters<typeof owedDeathSettled>[0];
    const parts = asFixture<Parts>({ trees, deps: { takeoverLimit: LIMIT } });

    await owedDeathSettled(asFixture<Parts>({ trees, deps: {} }), TREE, { taken: { token: 3 } });
    await owedDeathSettled(parts, TREE, { taken: { token: 1 } });
    expect(reads).not.toHaveBeenCalled();
    expect(await owedDeathOf(trees, ROOT)).toBeDefined();

    await owedDeathSettled(parts, TREE, { taken: { token: 3 } });
    expect(await owedDeathOf(trees, ROOT)).toBeUndefined();
  });

  it("is not written without a limit", async () => {
    const trees = storeOf();
    await oweDeath(trees, undefined, { ...ROOT, token: 1 });

    expect(await owedDeathOf(trees, ROOT)).toBeUndefined();
  });
});

describe("#1878: whether a take asks for an owed death", () => {
  const taken = { ...ROOT, threadId: "thread-1", checkpointThread: "root-1" };
  const partsOf = () => {
    const trees = storeOf();
    const reads = vi.spyOn(trees, "findByIdInTree");
    type Parts = Parameters<typeof takeoverLimitReached>[0];
    return { reads, parts: asFixture<Parts>({ trees, deps: { takeoverLimit: LIMIT } }) };
  };

  it("not at the first lease of the execution: nobody can have died before it", async () => {
    const { parts, reads } = partsOf();

    expect(await takeoverLimitReached(parts, taken, { token: 1 })).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
  });

  it("at every later one", async () => {
    const { parts, reads } = partsOf();

    expect(await takeoverLimitReached(parts, taken, { token: 2 })).toBeUndefined();
    expect(reads).toHaveBeenCalled();
  });

  it("not for a child: its claim tells of the worker that died", async () => {
    const { parts, reads } = partsOf();

    expect(
      await takeoverLimitReached(parts, { ...taken, claim: "c-1" }, { token: 2 }),
    ).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("#1850: a holder whose instance was stopped in good order while a step still ran", () => {
  it("is no death to count, and the tree counts as read", async () => {
    const trees = storeOf();
    const child = { tree: TREE, executionId: "child-1" };
    await keptGivenUpIn(trees)({ ...child, token: 4 }, GivenUpWhy.Stopped);
    type Parts = Parameters<typeof takeoverLimitReached>[0];
    const parts = asFixture<Parts>({ trees, deps: { takeoverLimit: { max: 1 } } });
    const read = vi.fn(() => Promise.resolve());
    const taken = { ...child, threadId: "thread-1", checkpointThread: "child-1", claim: "c-1" };
    const lease = { token: 5, previousToken: 4 };

    const reading = { streak: undefined, isAtLimit: false, read };
    expect(await takeoverLimitReached(parts, taken, lease, reading)).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("#1878: takeover-owed edge cases", () => {
  it("deathKindOf returns 'counted', owes at sequential indices, pays with true at exact key, and handles malformed entries", async () => {
    const trees = storeOf();
    expect(await deathKindOf(trees, LIMIT, { ...ROOT, token: 1 }, ["root-1"])).toBe("counted");

    await oweDeath(trees, LIMIT, { ...ROOT, token: 1 });
    await oweDeath(trees, LIMIT, { ...ROOT, token: 2 });
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-owed/root-1/0/0")).toMatchObject({
      token: 1,
      isSpared: false,
    });
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-owed/root-1/0/1")).toMatchObject({
      token: 2,
      isSpared: false,
    });

    const owed = await owedDeathOf(trees, ROOT);
    await owed?.paid();
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-paid/root-1/0/1")).toBe(true);

    const dirty = storeOf();
    await dirty.saveIfAbsentInTree(TREE, "@agboss/takeover-owed/root-1/0/0", null);
    expect(await owedDeathOf(dirty, ROOT)).toBeUndefined();

    const text = storeOf();
    await text.saveIfAbsentInTree(TREE, "@agboss/takeover-owed/root-1/0/0", "bad");
    expect(await owedDeathOf(text, ROOT)).toBeUndefined();

    const nonBool = storeOf();
    await nonBool.saveIfAbsentInTree(TREE, "@agboss/takeover-owed/root-1/0/0", {
      token: 3,
      isSpared: "yes",
    });
    expect(await owedDeathOf(nonBool, ROOT)).toMatchObject({ token: 3, isSpared: false });
  });

  it("isFirstLease checks token === 1 and returns false when undefined", () => {
    expect(isFirstLease(undefined)).toBe(false);
    expect(isFirstLease({ token: 1 })).toBe(true);
    expect(isFirstLease({ token: 2 })).toBe(false);
  });
});

describe("#1878: TakeoverLimitError, isHeldUnread, readingLimitReached, and countedAt", () => {
  it("formats message, code, takeovers, spared, and isHeldUnread for step vs reading places", () => {
    const stepErr = new TakeoverLimitError(
      HoldReason.TakeoverLimit,
      "exec-1",
      { counted: 2, spared: 1 },
      { kind: "step", steps: ["pay"] },
    );
    const readErr = new TakeoverLimitError(
      HoldReason.TakeoverLimit,
      "exec-1",
      { counted: 2, spared: 0 },
      READING,
    );

    expect(TakeoverLimitError.code).toBe("execution.hold.takeover-limit");
    expect(stepErr.takeovers).toBe(3);
    expect(stepErr.spared).toBe(1);
    expect(stepErr.message).toContain("— it is held, its last step may have taken effect");
    expect(readErr.message).toContain("while its checkpoint or its payload was read — it is held");
    expect(readErr.message.endsWith(" — it is held")).toBe(true);
    expect(isHeldUnread(new Error("other"))).toBe(false);
    expect(isHeldUnread(stepErr)).toBe(false);
    expect(isHeldUnread(readErr)).toBe(true);
  });

  it("readingLimitReached respects missing limit, logs not-spared with ids, and records unread only for root", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    type Parts = Parameters<typeof readingLimitReached>[0];
    const noLimit = asFixture<Parts>({ trees, deps: { log: { warn } } });
    const reading = { streak: { counted: 1, spared: 0 }, isAtLimit: true, read: vi.fn() };
    expect(await readingLimitReached(noLimit, ROOT, reading)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    const parts = asFixture<Parts>({ trees, deps: { takeoverLimit: { max: 1 }, log: { warn } } });
    const child = { tree: TREE, executionId: "child-1" };
    expect(await readingLimitReached(parts, child, reading)).toBeInstanceOf(TakeoverLimitError);
    expect(warn).toHaveBeenCalledWith("execution.taken-over-again", expect.any(String), {
      executionId: "child-1",
      tenantId: "acme",
    });
    expect(await unreadOf(trees, TREE)).toBeUndefined();

    expect(await readingLimitReached(parts, ROOT, reading)).toBeInstanceOf(TakeoverLimitError);
    expect(await unreadOf(trees, TREE)).toMatchObject({
      reason: HoldReason.TakeoverLimit,
      streak: { counted: 1, spared: 0 },
    });
  });

  it("countedAt returns undefined without limit, spares when isSpared is true, and does not mark root step as unread", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    type Parts = Parameters<typeof countedAt>[0];
    const place = { kind: "step" as const, digest: "d-1", steps: ["pay"] };
    const noLimit = asFixture<Parts>({ trees, deps: { log: { warn } } });
    expect(await countedAt(noLimit, { ...ROOT, own: ["root-1"] }, 1, place)).toBeUndefined();

    const parts = asFixture<Parts>({ trees, deps: { takeoverLimit: { max: 1 }, log: { warn } } });
    expect(
      await countedAt(parts, { ...ROOT, own: ["root-1"], isSpared: true }, 1, place),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("execution.takeover-spared", expect.any(String), {
      executionId: "root-1",
      tenantId: "acme",
    });

    expect(
      await countedAt(parts, { ...ROOT, own: ["root-1"], isSpared: false }, 2, place),
    ).toBeInstanceOf(TakeoverLimitError);
    expect(await unreadOf(trees, TREE)).toBeUndefined();
  });

  it("countedAt returns undefined when takeoverLimit becomes undefined while awaiting persistence", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    let limit: { readonly max: number } | undefined = { max: 1 };
    const deps = {
      get takeoverLimit() {
        return limit;
      },
      log: { warn },
    };
    const saveIfAbsentInTree = trees.saveIfAbsentInTree.bind(trees);
    vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (...args) => {
      const saved = await saveIfAbsentInTree(...args);
      limit = undefined;
      return saved;
    });
    type Parts = Parameters<typeof countedAt>[0];
    const parts = asFixture<Parts>({ trees, deps });
    const place = { kind: "step" as const, digest: "d-1", steps: ["pay"] };
    expect(await countedAt(parts, { ...ROOT, own: ["root-1"] }, 1, place)).toBeUndefined();
  });

  it("takeoverLimitReached handles missing pause/remoteChildren/reading, undefined lease, and unreadable position", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    const findAllByTenantIdAndRootExecutionId = vi.fn(() => Promise.resolve([]));
    const workingGraph = {
      checkpointer: { getTuple: () => Promise.resolve(undefined) },
      getState: () => Promise.resolve({ tasks: [{ id: "t-1", name: "pay", interrupts: [] }] }),
    };
    type Parts = Parameters<typeof takeoverLimitReached>[0];
    const taken = {
      ...ROOT,
      threadId: "thread-1",
      checkpointThread: "root-1",
      graph:
        asFixture<NonNullable<Parameters<typeof takeoverLimitReached>[1]["graph"]>>(workingGraph),
    };
    const parts = asFixture<Parts>({
      trees,
      deps: { takeoverLimit: { max: 1 }, log: { warn } },
    });

    // lease undefined with no owed death returns undefined
    expect(await takeoverLimitReached(parts, taken, undefined)).toBeUndefined();

    // no pause, no remoteChildren, no reading: counts takeover and holds at max 1
    const reached = await takeoverLimitReached(parts, taken, { token: 2, previousToken: 1 });
    expect(reached).toBeInstanceOf(TakeoverLimitError);

    // pause present returns false/true pending predicate; unreadable position returns undefined
    const unreadGraph = { checkpointer: "none" };
    const withPause = asFixture<Parts>({
      trees: storeOf(),
      deps: {
        takeoverLimit: { max: 1 },
        log: { warn },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId } },
      },
    });
    expect(
      await takeoverLimitReached(
        withPause,
        { ...taken, graph: asFixture<typeof taken.graph>(unreadGraph) },
        { token: 2, previousToken: 1 },
      ),
    ).toBeUndefined();
    expect(findAllByTenantIdAndRootExecutionId).toHaveBeenCalledOnce();
  });

  it("takeoverLimitReached treats an owed death as working when pauses are absent", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    const interrupt = { value: { kind: "pause", id: "p-1" } };
    const waitingGraph = {
      checkpointer: { getTuple: () => Promise.resolve(undefined) },
      getState: () =>
        Promise.resolve({ tasks: [{ id: "t-1", name: "wait", interrupts: [interrupt] }] }),
    };
    type Parts = Parameters<typeof takeoverLimitReached>[0];
    const parts = asFixture<Parts>({
      trees,
      deps: { takeoverLimit: { max: 1 }, log: { warn } },
    });
    const taken = {
      ...ROOT,
      threadId: "thread-1",
      checkpointThread: "root-1",
      graph:
        asFixture<NonNullable<Parameters<typeof takeoverLimitReached>[1]["graph"]>>(waitingGraph),
    };
    expect(await takeoverLimitReached(parts, taken, { token: 2, previousToken: 1 })).toBeInstanceOf(
      TakeoverLimitError,
    );

    const pendingPause = { pauseId: "p-1", status: "pending", answer: undefined };
    const withPending = asFixture<Parts>({
      trees: storeOf(),
      deps: {
        takeoverLimit: { max: 1 },
        log: { warn },
        pause: {
          pauses: {
            findAllByTenantIdAndRootExecutionId: vi.fn(() => Promise.resolve([pendingPause])),
          },
        },
      },
    });
    expect(
      await takeoverLimitReached(withPending, taken, { token: 2, previousToken: 1 }),
    ).toBeUndefined();
  });
});

describe("#1878: reclaimedLease (child-takeover.ts)", () => {
  const row = {
    tenantId: "acme",
    rootExecutionId: "root-1",
    parentExecutionId: "root-1",
    executionId: "child-1",
    rootWorkflow: "RootWf",
    workflow: "ChildWf",
    depth: 1,
    queuedAt: new Date("2026-01-01T00:00:00.000Z"),
    status: ExecutionRecordStatus.Running,
    run: JSON.stringify({ type: "json", data: Buffer.from("{}").toString("base64") }),
    claimedAt: undefined as Date | undefined,
  };

  function makeChildRig(overrides: {
    readonly pause?: unknown;
    readonly hold?: unknown;
    readonly lease?: {
      readonly taken?: { readonly token: number; readonly previousToken?: number };
      readonly reading?: {
        readonly streak?: { readonly counted: number; readonly spared: number };
        readonly isAtLimit: boolean;
        readonly read: () => Promise<void>;
      };
      readonly release: () => Promise<void>;
      readonly lost?: AbortSignal;
    };
    readonly hasRoot?: boolean;
    readonly hasChild?: boolean;
    readonly turnsFind?: () => Promise<unknown>;
    readonly serdeLoads?: () => Promise<unknown>;
    readonly max?: number;
  }) {
    const trees = storeOf();
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({ reason: HoldReason.TakeoverLimit }));
    const warn = vi.fn();
    const leases = {
      pauseOf: vi.fn(() => Promise.resolve({ pause: overrides.pause, hold: overrides.hold })),
      tryHold: vi.fn(() => Promise.resolve(overrides.lease)),
      raiseFrameworkHold,
    };
    const records = {
      findByTenantIdAndRunId: vi.fn(() =>
        Promise.resolve({ status: ExecutionRecordStatus.Running, threadId: "t-1" }),
      ),
    };
    const rootDeps = {
      config: { version: "1.0.0" },
      build: { buildId: "build-1" },
      takeoverLimit: { max: overrides.max ?? 1 },
      log: { warn },
      turns: {
        findByTenantIdAndRunId:
          overrides.turnsFind ?? vi.fn(() => Promise.resolve({ threadId: "t-1" })),
      },
    };
    const childDeps = {
      graph: {
        name: "child-wf",
        nodes: new Map(),
        starts: [],
        launches: [],
        branchNodes: new Set(),
        flow: [],
        analysis: { recursion: new Map() },
      },
      prompts: {},
      routers: [],
      memories: undefined,
      guardrails: undefined,
      replyInterpreters: undefined,
      rerankers: undefined,
      featureSets: undefined,
      config: { version: "1.0.0", defaults: {}, agents: {} },
      registry: { agents: new Map() },
      components: new Map(),
      maxSteps: 10,
      pause: { checkpointer: new MemorySaver() },
    };
    const defaultRun = {
      thread: "th-c",
      threadId: "t-c",
      input: {},
      initial: {},
      parent: {},
      piiPolicies: [],
    };
    const loadsTyped = overrides.serdeLoads ?? vi.fn(() => Promise.resolve(defaultRun));
    const rootOf = vi.fn(() => (overrides.hasRoot === false ? undefined : { deps: rootDeps }));
    const parts = asFixture<Parameters<typeof reclaimedLease>[0]>({
      trees,
      leases,
      records,
      queue: { findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)) },
      serde: { loadsTyped },
      registry: {
        rootOf,
        depsOf: vi.fn(() => (overrides.hasChild === false ? undefined : childDeps)),
      },
      log: { warn },
    });
    return { parts, trees, leases, loadsTyped, rootOf, raiseFrameworkHold, warn };
  }

  it("returns undefined when the tree is still or no lease is acquired", async () => {
    const still = makeChildRig({ hold: { reason: HoldReason.TakeoverLimit } });
    expect(await reclaimedLease(still.parts, asFixture(row))).toBeUndefined();
    expect(still.leases.tryHold).not.toHaveBeenCalled();

    const noLease = makeChildRig({ lease: undefined });
    expect(await reclaimedLease(noLease.parts, asFixture(row))).toBeUndefined();
  });

  it("returns lease when there is no previousToken, or root/child deps are missing", async () => {
    const read = vi.fn(() => Promise.resolve());
    const lease = {
      taken: { token: 1 },
      reading: { streak: { counted: 1, spared: 0 }, isAtLimit: true, read },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const noPrev = makeChildRig({ lease });
    expect(await reclaimedLease(noPrev.parts, asFixture(row))).toBe(lease);
    expect(noPrev.rootOf).not.toHaveBeenCalled();
    expect(noPrev.loadsTyped).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(noPrev.raiseFrameworkHold).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();

    const noTakenLease = {
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const noTaken = makeChildRig({ lease: noTakenLease });
    expect(await reclaimedLease(noTaken.parts, asFixture(row))).toBe(noTakenLease);
    expect(noTaken.rootOf).not.toHaveBeenCalled();
    expect(noTakenLease.release).not.toHaveBeenCalled();

    const prevLease = {
      taken: { token: 2, previousToken: 1 },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const noRoot = makeChildRig({ lease: prevLease, hasRoot: false });
    expect(await reclaimedLease(noRoot.parts, asFixture({ ...row, rootWorkflow: "missing" }))).toBe(
      prevLease,
    );
    const noChild = makeChildRig({ lease: prevLease, hasChild: false });
    expect(await reclaimedLease(noChild.parts, asFixture(row))).toBe(prevLease);
  });

  it("returns lease after marking read when run decoding fails, with or without reading note", async () => {
    const read = vi.fn(() => Promise.resolve());
    const withReading = {
      taken: { token: 2, previousToken: 1 },
      reading: { streak: undefined, isAtLimit: false, read },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const rig = makeChildRig({
      lease: withReading,
      serdeLoads: () => Promise.reject(new Error("corrupt")),
    });
    expect(await reclaimedLease(rig.parts, asFixture(row))).toBe(withReading);
    expect(read).toHaveBeenCalledOnce();
    expect(withReading.release).not.toHaveBeenCalled();

    const withoutReading = {
      taken: { token: 2, previousToken: 1 },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const rig2 = makeChildRig({
      lease: withoutReading,
      serdeLoads: () => Promise.reject(new Error("corrupt")),
    });
    expect(await reclaimedLease(rig2.parts, asFixture(row))).toBe(withoutReading);
  });

  it("holds and releases when unread without record, or when child reaches takeover limit", async () => {
    const read = vi.fn(() => Promise.resolve());
    const unreadLease = {
      taken: { token: 2, previousToken: 1 },
      reading: { streak: { counted: 1, spared: 0 }, isAtLimit: true, read },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const noRecord = makeChildRig({
      lease: unreadLease,
      turnsFind: () => Promise.resolve(undefined),
    });
    expect(await reclaimedLease(noRecord.parts, asFixture(row))).toBeUndefined();
    expect(unreadLease.release).toHaveBeenCalledOnce();
    expect(noRecord.raiseFrameworkHold).not.toHaveBeenCalled();

    const limitLease = {
      taken: { token: 2, previousToken: 1 },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const limited = makeChildRig({ lease: limitLease });
    expect(await reclaimedLease(limited.parts, asFixture(row))).toBeUndefined();
    expect(limited.raiseFrameworkHold).toHaveBeenCalledOnce();
    expect(limitLease.release).toHaveBeenCalledOnce();
    expect(await limited.trees.findByIdInTree(TREE, "@agboss/takeover-held/0/0")).toMatch(
      /^execution child-1 lost its process 1 time/,
    );

    const underLimitLease = {
      taken: { token: 2, previousToken: 1 },
      release: vi.fn(() => Promise.resolve()),
      lost: new AbortController().signal,
    };
    const underLimit = makeChildRig({ lease: underLimitLease, max: 3 });
    expect(await reclaimedLease(underLimit.parts, asFixture(row))).toBe(underLimitLease);
    expect(underLimit.raiseFrameworkHold).not.toHaveBeenCalled();
    expect(underLimitLease.release).not.toHaveBeenCalled();
  });
});

describe("#1878: unbegun-takeover.ts and undo-takeover.ts", () => {
  it("isUnbegunHeldUnread returns true when already held or reading limit reached; restedHeld moves queued record to running", async () => {
    const trees = storeOf();
    const state = { tenantId: "acme", threadId: "t-1", runId: "root-1", startedVersion: "1.0.0" };
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({ reason: HoldReason.TakeoverLimit }));
    const completeIfStatus = vi.fn(() => Promise.resolve(true));
    const warn = vi.fn();
    type Parts = Parameters<typeof isUnbegunHeldUnread>[0];

    const alreadyHeld = asFixture<Parts>({
      trees,
      leases: {
        pauseOf: vi.fn(() => Promise.resolve({ hold: { reason: HoldReason.TakeoverLimit } })),
      },
      deps: { takeoverLimit: { max: 1 }, log: { warn } },
    });
    expect(await isUnbegunHeldUnread(alreadyHeld, state, { taken: { token: 1 } })).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    const notHeld = asFixture<Parts>({
      trees,
      leases: { pauseOf: vi.fn(() => Promise.resolve({})), raiseFrameworkHold },
      deps: {
        build: { buildId: "build-1" },
        graph: {
          name: "root-wf",
          nodes: new Map(),
          starts: [],
          launches: [],
          branchNodes: new Set(),
          flow: [],
          analysis: { recursion: new Map() },
        },
        prompts: {},
        routers: [],
        memories: undefined,
        guardrails: undefined,
        replyInterpreters: undefined,
        rerankers: undefined,
        featureSets: undefined,
        config: { version: "1.0.0", defaults: {}, agents: {} },
        registry: { agents: new Map() },
        clock: new VirtualClock(),
        observer: { onExecutionPause: vi.fn(() => Promise.resolve()) },
        takeoverLimit: { max: 1 },
        log: { warn },
        turns: {
          findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
          completeIfStatus,
        },
      },
    });
    expect(await isUnbegunHeldUnread(notHeld, state, { taken: { token: 1 } })).toBe(false);
    expect(
      await isUnbegunHeldUnread(notHeld, state, {
        taken: { token: 2, previousToken: 1 },
        reading: { streak: { counted: 1, spared: 0 }, isAtLimit: true, read: vi.fn() },
      }),
    ).toBe(true);
    expect(raiseFrameworkHold).toHaveBeenCalledOnce();

    // restedHeld: no record
    await restedHeld(notHeld, state);
    expect(completeIfStatus).not.toHaveBeenCalled();

    // restedHeld: queued record moves to running with trigger Start and empty turns
    const withRecord = asFixture<Parts>({
      trees,
      leases: { pauseOf: vi.fn(() => Promise.resolve({})) },
      deps: {
        turns: {
          findByTenantIdAndRunId: vi.fn(() =>
            Promise.resolve({ id: "rec-1", threadId: "t-1", costUsd: 0.25 }),
          ),
          completeIfStatus,
        },
      },
    });
    await restedHeld(withRecord, state);
    expect(completeIfStatus).toHaveBeenCalledExactlyOnceWith(
      "rec-1",
      ExecutionRecordStatus.Queued,
      {
        status: ExecutionRecordStatus.Running,
        steps: [],
        route: [],
        replyWith: "",
        stopReason: "",
        costUsd: 0.25,
      },
      { trigger: StatusTrigger.Start },
    );
  });

  it("undoTakeoverOf marks read, filters open entries, sorts highest sequence first, hashes keys, and throws at limit", async () => {
    const trees = storeOf();
    const warn = vi.fn();
    const explains = vi.fn(() => false);
    const state = { tenantId: "acme", threadId: "t-1", runId: "root-1", startedVersion: "1.0.0" };
    type Parts = Parameters<typeof undoTakeoverOf>[0];
    const parts = asFixture<Parts>({
      trees,
      leases: new InMemoryExecutionLeaseRepository(
        storeClockOf(new VirtualClock()),
        applicationOn(":memory:"),
        new InMemoryDatabase(),
      ),
      deps: { takeoverLimit: { max: 1, outages: { explains } }, log: { warn } },
    });
    const read = vi.fn(() => Promise.resolve());
    const entry = (
      key: string,
      sequence: number,
      status: CompensationEntryStatus,
      compensator: string,
    ) =>
      asFixture<Parameters<ReturnType<typeof undoTakeoverOf>["counted"]>[0][number]>({
        key,
        sequence,
        status,
        compensator,
      });

    // no previousToken -> no throw, read still called
    await undoTakeoverOf(parts, state, {
      taken: { token: 1 },
      reading: { streak: undefined, isAtLimit: false, read },
    }).counted([entry("b", 2, CompensationEntryStatus.Open, "undo-b")]);
    expect(read).toHaveBeenCalledOnce();

    // no taken lease -> no throw, read still called
    await undoTakeoverOf(parts, state, {
      reading: { streak: undefined, isAtLimit: false, read },
    }).counted([entry("b", 2, CompensationEntryStatus.Open, "undo-b")]);
    expect(read).toHaveBeenCalledTimes(2);

    // no open entries -> no throw
    await undoTakeoverOf(parts, state, {
      taken: { token: 2, previousToken: 1 },
    }).counted([entry("done", 99, CompensationEntryStatus.Closed, "undo-done")]);

    // unsorted open entries + closed entry with highest sequence -> throws with highest open compensator and sorted digest
    const expectedDigest = `undo-${createHash("sha256")
      .update(JSON.stringify(["a", "b"]))
      .digest("base64url")
      .slice(0, 22)}`;
    await expect(
      undoTakeoverOf(parts, state, {
        taken: { token: 2, previousToken: 1 },
      }).counted([
        entry("b", 1, CompensationEntryStatus.Open, "undo-b"),
        entry("a", 3, CompensationEntryStatus.Open, "undo-a"),
        entry("closed", 10, CompensationEntryStatus.Closed, "undo-closed"),
      ]),
    ).rejects.toMatchObject({
      place: { kind: "undo", digest: expectedDigest, steps: ["undo-a"] },
    });
    expect(warn).toHaveBeenCalledWith("execution.taken-over-again", expect.any(String), {
      executionId: "root-1",
      tenantId: "acme",
    });
    expect(explains).toHaveBeenCalledExactlyOnceWith(["root-1", "t-1"]);
  });
});
