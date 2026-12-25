// #1616 (review B2): the fair claim's published cases refuse the queues that are wrong the way a store's first try is. Each wrong
// queue runs every case of the root queue's fairness contract and of the two queues' shared cap; the cases it fails are listed here.
import { describe, expect, it } from "vitest";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { refusedBy } from "./fixtures/refused-by.js";
import {
  DeepestLevelChildren,
  PruneAllRoots,
  RunningOnlyRoots,
  StickyMarkRoots,
  UnfencedRoots,
  WholeChargeRoots,
} from "./fixtures/wrong-marks.js";
import {
  LeakyRoots,
  OwnCountRoots,
  RacyRoots,
  SharedShadowRoots,
  StandingTimeRoots,
  WallClockRoots,
} from "./fixtures/wrong-queues.js";

describe("#1616: the contracts refuse a queue that claims wrongly", () => {
  it("the right queue fails none", async () => {
    expect(await refusedBy(InMemoryRootExecutionQueueRepository)).toEqual({
      queue: [],
      children: [],
      shared: [],
    });
  });

  it("a queue that locks the row alone, and counts and charges from a snapshot: refused by the claims made at once", async () => {
    expect(await refusedBy(RacyRoots)).toEqual({
      queue: [
        "claims made at once over two instances never take a tenant over its cap",
        "claims made at once take each row once, and serve the tenants in turn",
        "claims made at once charge their tenant each: none of the charges is lost",
      ],
      children: [],
      shared: ["claims made at once on both queues never take a tenant over its cap"],
    });
  });

  it("a queue that keeps a running counter: refused by each way out of Running it forgets, and by all it cannot count", async () => {
    const { queue, shared } = await refusedBy(LeakyRoots);
    expect(queue).toEqual(
      expect.arrayContaining([
        "a row that leaves Running by requeueIfClaimed frees its tenant's place",
        "a row that leaves Running by completeIfClaimed frees its tenant's place",
        "a row that waits for its remote children takes no place, and takes it again when it goes on",
      ]),
    );
    expect(shared).toEqual(
      expect.arrayContaining([
        "a running child fills the cap for the roots, and a running root for the children",
        "a row whose worker died frees its place when its lease runs out, not before; a renewed one keeps it",
      ]),
    );
  });

  it("a queue that counts its own running rows only: right alone, refused by every case the two queues and the leases share", async () => {
    expect(await refusedBy(OwnCountRoots)).toEqual({
      queue: [],
      children: [],
      shared: [
        "a running child fills the cap for the roots, and a running root for the children",
        "claims made at once on both queues never take a tenant over its cap",
        "least-in-flight counts a tenant's children when it orders the roots",
        "a cap of one drains a tree of any depth — a parent that waits takes no place, and one leaf works at a time",
        "a row whose worker died frees its place when its lease runs out, not before; a renewed one keeps it",
        "a claimed row counts before its worker took the lease",
        "a tree the framework holds takes no place, its children neither, and takes it again once the hold is cleared",
        "a paused root an answer resumed counts while its lease lives: it goes on at the cap, and no queued one starts",
        "a root that paused while it was marked as waiting is at work when an answer resumes it",
        "a mark that lands after a root's holder released the lease changes nothing for the next one",
        "a claimed row whose worker died before it took the lease frees its place 30 seconds after the claim, unless the leases are elsewhere",
      ],
    });
  });

  it("a queue that claims shadows last and by the tenants' share: refused by what a shadow costs its tenant (#1665)", async () => {
    expect(await refusedBy(SharedShadowRoots)).toEqual({
      queue: [
        "the live rows take their turns first, the shadows go by the longest wait, whoever's turn it is (#1665)",
        "a shadow's claim, also one put back, charges its tenant nothing (#1665)",
        "a shadow's claim leaves the system's virtual time where it was (#1665)",
        "a tenant with only shadows waiting is no part of the waiting shares (#1665)",
        "neither its tenant's cap nor an instance's exclusion holds a shadow back (#1665)",
      ],
      children: [],
      shared: [],
    });
  });

  it("the first formula, a start never before the wall clock: refused by the claims a minute apart and by a burst alone", async () => {
    const { queue } = await refusedBy(WallClockRoots);
    expect(queue).toEqual(
      expect.arrayContaining([
        "claims a minute apart are served in turn, as claims at one instant are",
        "weighted claims a minute apart follow the weights, as claims at one instant do",
        "a tenant that used the free slots alone owes nothing — a newcomer is served in turn with it, not before all of it",
      ]),
    );
  });

  it("the second formula, the start of the last claim as the system's time: refused by the newcomers before every claim", async () => {
    const { queue } = await refusedBy(StandingTimeRoots);
    expect(queue).toEqual(
      expect.arrayContaining([
        "a new tenant before every claim does not starve one that waits",
        "a new tenant before every claim does not starve one that waits, by weight",
      ]),
    );
  });

  it.each([
    {
      name: "marks a running row alone",
      Roots: RunningOnlyRoots,
      queue: [],
      shared: [
        "a resumed root that waits for its remote child leaves it the place, though its row says paused",
        "a mark of before a root's pause changes nothing after it, though no lease row says so",
      ],
    },
    {
      name: "takes a mark of any lease",
      Roots: UnfencedRoots,
      queue: [
        "a mark that lands after one under a later lease token changes nothing",
        "the last mark's token outlives a claim put back: a former holder's mark changes nothing on the next claim",
      ],
      shared: [
        "a mark of a root's holder whose lease another one took changes nothing, before the next holder made any",
        "a mark that lands after a root's holder released the lease changes nothing for the next one",
        "a mark of before a root's pause changes nothing after it, though no lease row says so",
      ],
    },
    {
      name: "leaves the mark on a row that paused",
      Roots: StickyMarkRoots,
      queue: [],
      shared: [
        "a root that paused while it was marked as waiting is at work when an answer resumes it",
      ],
    },
    {
      name: "gives back a whole claim, whatever it was charged",
      Roots: WholeChargeRoots,
      queue: ["a claim put back by two instances at once is given back once"],
      shared: [],
    },
    {
      name: "deletes every tenant's state in its retention",
      Roots: PruneAllRoots,
      queue: [
        "the retention of ended roots leaves the turns where they were: a tenant ahead of the others stays ahead",
      ],
      shared: [],
    },
  ])("a root queue that $name: refused", async ({ Roots, queue, shared }) => {
    expect(await refusedBy(Roots)).toEqual({ queue, children: [], shared });
  });

  it("a child queue that looks at the deepest level alone: refused by the shallower row of a tenant with room", async () => {
    expect(await refusedBy(InMemoryRootExecutionQueueRepository, DeepestLevelChildren)).toEqual({
      queue: [],
      children: [
        "a deeper child of a tenant at its cap waits, and another tenant's shallower one goes",
      ],
      shared: [],
    });
  });
});
