/**
 * A held lease over a tree that is erased meanwhile: no renewal and no reclaim counts for its holder once the tree's mark is
 * set, by the root's lease and by a child's own, and a mark that cannot be read extends nothing.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { describe, expect, it } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { HeldLease } from "../../src/app/held-lease.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ExecutionLeaseLostError } from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ClaimedExecution, TreeGone } from "../../src/infrastructure/tree-gone.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { seconds } from "../../src/units/index.js";
import { passLive } from "../helpers/live-time.js";
import { storeClockOf } from "../helpers/store-clock.js";

const ROOT = { tenantId: "acme", rootExecutionId: "root" };
const CHILD = { tenantId: "acme", rootExecutionId: "root/child" };

/** The in-memory lease store whose question after the tree's mark is counted, and fails or answers late when told to. */
class MarkedLeaseRepository extends InMemoryExecutionLeaseRepository {
  isMarkUnreadable = false;
  /** Awaited between the read of the mark and its answer. */
  answerAfter: Promise<unknown> | undefined;
  asked = 0;

  override async treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined> {
    this.asked += 1;
    if (this.isMarkUnreadable) throw new Error("the lease store is down");
    const gone = await super.treeGoneOf(execution);
    await this.answerAfter;
    return gone;
  }
}

/** The lease of `tree`, held with its timers at a closed gate, so that every renewal is the test's, unless the gate is open. */
async function held(
  tree: typeof ROOT,
  {
    clock = new VirtualClock(),
    isGateOpen = false,
  }: { readonly clock?: VirtualClock; readonly isGateOpen?: boolean } = {},
) {
  const application = applicationContextOf({
    ...{ name: "erased-lease-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const store = new MarkedLeaseRepository(storeClockOf(clock), application, new InMemoryDatabase());
  for (const executionId of ["root", "root/child"])
    await store.claimExecutionId({ tenantId: "acme", executionId, rootExecutionId: "root" });
  const gate = new LeaseGate();
  if (!isGateOpen) gate.close();
  const lease = await executionLeasesOf(store, gate.clockOf(clock), NO_LOSS).hold(
    tree,
    undefined,
    TEST_TAKE,
  );
  if (!(lease instanceof HeldLease)) throw new TypeError("a held lease was expected");
  const erase = () => store.markErased({ ...ROOT, ownerId: undefined, threadId: undefined });
  return { clock, store, lease, erase };
}

describe.each([
  ["the root's lease", ROOT],
  ["a child's own lease", CHILD],
])("a holder of an erased tree: %s", (_what, tree) => {
  it.each(["renewNow", "renew"] as const)("loses the lease at its next %s", async (renewal) => {
    const { lease, erase } = await held(tree);
    await lease[renewal]();
    await erase();

    await expect(lease[renewal]()).rejects.toBeInstanceOf(ExecutionLeaseLostError);

    expect(lease.signal.aborted).toBe(true);
  });

  it("does not take a yielded lease back", async () => {
    const { lease, erase } = await held(tree);

    await expect(lease.yieldWhile(erase)).rejects.toBeInstanceOf(ExecutionLeaseLostError);

    expect(lease.signal.aborted).toBe(true);
  });
});

it("a child still at work long after its root ended is trusted by nobody one lease after the mark", async () => {
  const { clock, store, lease, erase } = await held(CHILD);
  const root = await store.acquire(ROOT.tenantId, ROOT.rootExecutionId, seconds(30));
  if (root === undefined) throw new Error("the root's lease was free");
  // the root is over and nothing else of the tree is left: its child renews for an hour more
  await store.release(root);
  for (let renewal = 0; renewal < 360; renewal += 1) {
    await clock.advance(seconds(10));
    await lease.renewNow();
  }
  expect(lease.signal.aborted).toBe(false);
  const trusted = lease.trustedUntil;

  await erase();
  const marked = clock.now().getTime();

  await expect(lease.renewNow()).rejects.toBeInstanceOf(ExecutionLeaseLostError);
  expect(lease.signal.aborted).toBe(true);
  expect(lease.trustedUntil).toBe(trusted);
  expect(trusted).toBeLessThanOrEqual(marked + seconds(30));
});

describe("the read of the mark", () => {
  it("counts from before it was sent: an answer that comes back after the mark extends to one lease from the request, never from the answer", async () => {
    const { clock, store, lease, erase } = await held(ROOT);
    await clock.advance(seconds(10));
    const sentAt = clock.now().getTime();
    let answer = (): void => undefined;
    store.answerAfter = new Promise<void>((resolve) => {
      answer = resolve;
    });

    const asked = store.asked;
    const renewal = lease.renew();
    // the renewal waits for its turn first: the mark is set once its read has been answered by the store
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.asked).toBe(asked + 1);
    await erase();
    await clock.advance(seconds(4));
    answer();
    await renewal;

    expect(lease.trustedUntil).toBe(sentAt + seconds(29));
  });

  it("that fails extends nothing: the next one that answers does", async () => {
    const { clock, store, lease } = await held(ROOT);
    await clock.advance(seconds(10));
    const before = lease.trustedUntil;
    store.isMarkUnreadable = true;

    await lease.renew();

    expect(lease.trustedUntil).toBe(before);
    expect(lease.signal.aborted).toBe(false);
    store.isMarkUnreadable = false;
    await lease.renew();
    expect(lease.trustedUntil).toBe(before + seconds(10));
  });

  it("that fails refuses the renewal an effect waits for", async () => {
    const { store, lease } = await held(ROOT);
    store.isMarkUnreadable = true;

    await expect(lease.renewNow()).rejects.toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("is eight reads a minute for a lease that is held", async () => {
    const clock = new VirtualClock();
    const { store, lease } = await held(ROOT, { clock, isGateOpen: true });
    await passLive(clock, seconds(30));
    const before = store.asked;

    await passLive(clock, seconds(60));

    expect(store.asked - before).toBe(8);
    expect(lease.signal.aborted).toBe(false);
  });

  it("is one read a renewal", async () => {
    const { store, lease } = await held(ROOT);
    const before = store.asked;

    await lease.renew();
    await lease.renewNow();

    expect(store.asked - before).toBe(2);
  });
});
