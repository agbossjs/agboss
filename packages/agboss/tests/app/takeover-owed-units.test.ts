/** #1878: a death found by an instance that gives the lease back unused is written down, and counted once by the next take that counts. */
import { describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { GivenUpWhy, keptGivenUpIn } from "../../src/app/lease-abandon.js";
import { takeoverLimitReached } from "../../src/app/takeover-limit.js";
import { oweDeath, owedDeathOf, owedDeathSettled } from "../../src/app/takeover-owed.js";
import { forgottenTakeovers } from "../../src/app/takeover-streak.js";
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
