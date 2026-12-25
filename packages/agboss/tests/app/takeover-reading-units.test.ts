/** #1878: the notes of the takes that read a tree: the chain of the tokens, and how far back each holder died while it read. */
import { describe, expect, it } from "vitest";
import { treesReadBy, RecentIds } from "../../src/app/recent-ids.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { forgottenTakeovers } from "../../src/app/takeover-streak.js";
import { GivenUpWhy } from "../../src/app/lease-abandon.js";
import { takeoverNotesIn } from "../../src/app/takeover-reading.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryExecutionTreeRepository,
  type ExecutionTreeValue,
} from "../../src/infrastructure/execution-tree.repository.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROOT = { tenantId: "acme", rootExecutionId: "root-1" };
const TAKE = { reason: LeaseTakeoverReason.Recovered };

/** The take of `token`, over the one of `previous`. */
const leaseOf = (token: number, previous?: number, executionId = "root-1"): ExecutionLease =>
  asFixture<ExecutionLease>({
    tenantId: "acme",
    rootExecutionId: executionId,
    token,
    takenOverFrom: previous === undefined ? undefined : { token: previous },
  });

function rigOf({
  max = 3,
  isOutage = () => false,
}: { readonly max?: number; readonly isOutage?: () => boolean } = {}) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const { noteReading: note, keepGivenUp } = takeoverNotesIn(trees, {
    max,
    outages: { explains: isOutage },
  });
  if (note === undefined) throw new Error("a limit is set");
  return { trees, note, keepGivenUp };
}

describe("#1878: a take that reads its tree", () => {
  it("over a dead reader counts it, and as many before it as died the same way", async () => {
    const { note } = rigOf();

    expect((await note(leaseOf(2, 1), TAKE))?.streak).toBeUndefined();
    expect((await note(leaseOf(3, 2), TAKE))?.streak).toEqual({ counted: 2, spared: 0 });
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toEqual({ counted: 3, spared: 0 });
  });

  it("says when nobody is to read the tree any more: at the limit, or at the ceiling of the spared", async () => {
    const counted = rigOf({ max: 2 });
    expect((await counted.note(leaseOf(2, 1), TAKE))?.isAtLimit).toBe(false);
    expect((await counted.note(leaseOf(3, 2), TAKE))?.isAtLimit).toBe(true);

    const spared = rigOf({ max: 1, isOutage: () => true });
    const atLimit: unknown[] = [];
    for (let token = 2; token < 12; token += 1)
      atLimit.push((await spared.note(leaseOf(token, token - 1), TAKE))?.isAtLimit);
    expect(atLimit).toEqual([...Array.from({ length: 9 }, () => false), true]);
  });

  it("writes nothing for a lease its last holder gave back, and the chain ends there", async () => {
    const { note } = rigOf();
    await note(leaseOf(2, 1), TAKE);

    expect(await note(leaseOf(3), TAKE)).toBeUndefined();
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
  });

  it("over a holder that had read counts none: it died of the work", async () => {
    const { note } = rigOf();
    await note(leaseOf(2, 1), TAKE);
    await (await note(leaseOf(3, 2), TAKE))?.read();

    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
  });

  it("counts anew after a lift", async () => {
    const { note, trees } = rigOf();
    await note(leaseOf(2, 1), TAKE);
    await note(leaseOf(3, 2), TAKE);
    await forgottenTakeovers(trees, ROOT, 1);

    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
    expect((await note(leaseOf(5, 4), TAKE))?.streak).toEqual({ counted: 2, spared: 0 });
  });

  it("spares a death an outage explains, and one whose holder wrote that it lives", async () => {
    let isDown = true;
    const { note, keepGivenUp } = rigOf({ isOutage: () => isDown });
    await note(leaseOf(2, 1), TAKE);
    isDown = false;
    await keepGivenUp({ tree: ROOT, executionId: "root-1", token: 2 }, GivenUpWhy.Unreached);

    expect((await note(leaseOf(3, 2), TAKE))?.streak).toEqual({ counted: 0, spared: 2 });
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toEqual({ counted: 1, spared: 2 });
  });

  it("looks back no further than the ceiling", async () => {
    const { note } = rigOf({ max: 1 });
    for (let token = 2; token < 15; token += 1) await note(leaseOf(token, token - 1), TAKE);

    expect((await note(leaseOf(15, 14), TAKE))?.streak).toEqual({ counted: 10, spared: 0 });
  });

  it("a child has a chain of its own, in the keys of its root's tree", async () => {
    const { note, trees } = rigOf();
    const take = { ...TAKE, rootExecutionId: "root-1" };
    await note(leaseOf(2, 1), TAKE);
    await note(leaseOf(2, 1, "child-1"), take);

    expect((await note(leaseOf(3, 2, "child-1"), take))?.streak).toEqual({ counted: 2, spared: 0 });
    expect(await trees.findByIdInTree(ROOT, "@agboss/takeover-reading/child-1/3")).toEqual({
      after: 2,
      lifts: 0,
      isSpared: false,
    });
  });

  it.each<ExecutionTreeValue>([null, "text", { after: "2", lifts: 0 }, { after: 2 }])(
    "a note nobody can read (%j) ends the chain",
    async (damaged) => {
      const { note, trees } = rigOf();
      await trees.saveIfAbsentInTree(ROOT, "@agboss/takeover-reading/root-1/2", damaged);

      expect((await note(leaseOf(3, 2), TAKE))?.streak).toBeUndefined();
    },
  );

  it("without a limit there is no note to write", () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());

    expect(takeoverNotesIn(trees, undefined).noteReading).toBeUndefined();
  });
});

describe("#1878: the trees a process has read", () => {
  it("forgets the oldest first, and one seen again is the newest", () => {
    const ids = new RecentIds(2);
    for (const id of ["a", "b", "a", "c"]) ids.add(id);

    expect(["a", "b", "c"].map((id) => ids.has(id))).toEqual([true, false, true]);
  });

  it("are those of one application's instance", () => {
    const [one, other] = [asFixture<AppDeps>({}), asFixture<AppDeps>({})];
    treesReadBy(one).add("root-1");

    expect(treesReadBy(one).has("root-1")).toBe(true);
    expect(treesReadBy(other).has("root-1")).toBe(false);
  });
});
