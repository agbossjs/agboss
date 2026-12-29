/**
 * #1614: a recovery lets go of a tree at its take, before this build is written on the execution, when the tree ended or when an answer
 * recorded since the look does not fit this build.
 */
import { describe, expect, it, vi } from "vitest";
import { admittedUnder, recoveryTakeOf, resumeTakeOf } from "../../src/app/recovery-take.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1.0.0" };

function takeOf(status: string, answerFit?: { isLeft: () => Promise<boolean> }) {
  const deps = { turns: { byIds: () => Promise.resolve([{ status }]) } };
  return recoveryTakeOf({ deps, answerFit } as never, { ...STATE, turnId: "turn-1" }, STATE);
}

describe("the take of a recovery", () => {
  it.each([
    ["the tree still runs and its answers fit", "running", false, false],
    ["the tree ended", "answered", false, true],
    ["an answer does not fit this build", "running", true, true],
  ])("%s: over is %s, %s, %s", async (_, status, isLeft, isOver) => {
    const looks = vi.fn(() => Promise.resolve(isLeft));

    expect(await takeOf(status, { isLeft: looks }).isOver?.()).toBe(isOver);
    if (status === "running") expect(looks).toHaveBeenCalledExactlyOnceWith(STATE);
  });

  it("an application without the check takes a tree that runs", async () => {
    expect(await takeOf("running").isOver?.()).toBe(false);
  });
});

describe("resumeTakeOf", () => {
  it("takes the root as Resumed and marks it as reading", () => {
    expect(resumeTakeOf(undefined, STATE)).toEqual({
      reason: LeaseTakeoverReason.Resumed,
      isTakeover: false,
      isReading: true,
    });
  });
});

describe("admittedUnder", () => {
  const found = {
    interrupted: { ...STATE, turnId: "turn-1" },
    call: { signal: new AbortController().signal },
    state: STATE,
  };

  it("returns found untouched when admit is undefined", async () => {
    const result = await admittedUnder(
      { deps: {}, trees: {} } as never,
      { release: vi.fn() } as never,
      found,
      undefined,
    );
    expect(result).toBe(found);
  });

  it("merges origin, contexts and ownerId when present and preserves found when absent", async () => {
    const present = await admittedUnder(
      { deps: {}, trees: {} } as never,
      { release: vi.fn() } as never,
      found,
      () =>
        Promise.resolve({
          origin: "mesh" as never,
          contexts: { k: "v" } as never,
          ownerId: "alice",
        }),
    );
    expect(present.interrupted).toMatchObject({ origin: "mesh", contexts: { k: "v" } });
    expect(present.state).toMatchObject({ origin: "mesh", contexts: { k: "v" } });
    expect(present.call.ownerId).toBe("alice");

    const seeded = {
      interrupted: { ...found.interrupted, origin: "http" as never, contexts: { a: 1 } as never },
      call: found.call,
      state: { ...found.state, origin: "http" as never, contexts: { a: 1 } as never },
    };
    const absent = await admittedUnder(
      { deps: {}, trees: {} } as never,
      { release: vi.fn() } as never,
      seeded,
      () => Promise.resolve({ origin: undefined, contexts: undefined, ownerId: "bob" }),
    );
    expect(absent.interrupted).toMatchObject({ origin: "http", contexts: { a: 1 } });
    expect(absent.state).toMatchObject({ origin: "http", contexts: { a: 1 } });
    expect(absent.call.ownerId).toBe("bob");
  });

  it("owes the previous holder's death under the root tree before releasing on failure", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const release = vi.fn(() => Promise.resolve());
    const refusal = new Error("incompatible");

    await expect(
      admittedUnder(
        { deps: { takeoverLimit: { max: 3 } }, trees } as never,
        { taken: { previousToken: 7 }, release } as never,
        found,
        () => Promise.reject(refusal),
      ),
    ).rejects.toBe(refusal);

    expect(release).toHaveBeenCalledOnce();
    expect(
      await trees.findByIdInTree(
        { tenantId: "acme", rootExecutionId: "root-1" },
        "@agboss/takeover-owed/root-1/0/0",
      ),
    ).toEqual({ token: 7, isSpared: false });
  });

  it("#1843: a ledger that fails to book the tree's prices: the death owed, the lease given back, whoever admits", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const release = vi.fn(() => Promise.resolve());
    const down = new Error("ledger down");
    const admit = vi.fn();
    const deps = {
      takeoverLimit: { max: 3 },
      budgets: { ledger: { saveAll: () => Promise.reject(down) } },
      compensation: {
        outboundCalls: {
          findAllByTenantIdAndRootExecutionId: () =>
            Promise.resolve([
              {
                status: "completed",
                endedAt: "2026-12-25T10:00:00.000Z",
                cost: { usd: 1, ledgerId: "l-1", service: "outbound:bank", counters: [{}] },
              },
            ]),
        },
      },
      log: { error: vi.fn() },
    };
    const lease = { taken: { previousToken: 7 }, release };

    for (const admitting of [undefined, admit])
      await expect(
        admittedUnder({ deps, trees } as never, lease as never, found, admitting),
      ).rejects.toBe(down);

    expect(admit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
    expect(
      await trees.findByIdInTree(
        { tenantId: "acme", rootExecutionId: "root-1" },
        "@agboss/takeover-owed/root-1/0/0",
      ),
    ).toEqual({ token: 7, isSpared: false });
  });

  it("does not write an owed death when no previous token was taken over", async () => {
    const saveIfAbsentInTree = vi.fn(() => Promise.resolve(true));
    const release = vi.fn(() => Promise.resolve());
    const refusal = new Error("incompatible");

    await expect(
      admittedUnder(
        {
          deps: { takeoverLimit: { max: 3 } },
          trees: { findByIdInTree: () => Promise.resolve(undefined), saveIfAbsentInTree },
        } as never,
        { taken: undefined, release } as never,
        found,
        () => Promise.reject(refusal),
      ),
    ).rejects.toBe(refusal);

    expect(saveIfAbsentInTree).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
});
