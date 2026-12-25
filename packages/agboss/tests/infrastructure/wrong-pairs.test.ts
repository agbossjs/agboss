/**
 * #1616 (third review, R3): the published cases of the fair claim refuse the pairs of queues that are wrong in what a claim shares, in a
 * mark, in a count or in the retention. Each of them once passed every case, or stands beside one that did; the case named here refuses it.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { refusedBy } from "./fixtures/refused-by.js";
import { WRONG_PAIRS } from "./fixtures/wrong-pairs.js";
import { WRONG_SHARES } from "./fixtures/wrong-shares.js";

/** Where a case is: the root queue's contract, the child queue's, or the one of the cap they share. */
type Refusal = Partial<Awaited<ReturnType<typeof refusedBy>>>;

const inBoth = (name: string): Refusal => ({ queue: [name], children: [name] });
const ofEach = (name: (kind: string) => string): Refusal => ({
  shared: [name("root"), name("child")],
});

const SHARES: Record<keyof typeof WRONG_SHARES, Refusal> = {
  "leaves the tenants a claim passes over out of W": {
    queue: [
      "a tenant an instance excludes still waits: its share counts",
      "a tenant at its cap still waits: its share counts",
    ],
    children: [
      "a tenant an instance excludes still waits: its share counts",
      "a tenant at its cap still waits: its share counts",
    ],
  },
  "counts every depth in W": {
    children: ["only the tenants that wait at a depth share its claims"],
  },
  "counts the tenants of both queues in W": {
    shared: [
      "the children that wait share none of the claims of the root queue",
      "the roots that wait share none of the claims of the child queue",
    ],
  },
  "counts rows in W, not tenants": inBoth(
    "a new tenant before every claim does not starve one that waits",
  ),
  "counts tenants in W, not their weights": inBoth(
    "a new tenant before every claim does not starve one that waits, by weight",
  ),
  "takes the weight of a tenant's newest row for W": inBoth(
    "a tenant's share is the weight of its first queued row",
  ),
  "leaves the claimed tenant out of W": inBoth(
    "a tenant with a backlog and a tenant that came later are served in turn",
  ),
  "keeps a sum W that a tenant never leaves": inBoth(
    "a tenant back after an hour has no credit — it is served in turn with the tenant that never left",
  ),
  "keeps no virtual time for least-in-flight": inBoth(
    "least-in-flight serves tenants with nothing at work in turn",
  ),
  "keeps one V for every level": {
    children: ["claims of deeper children leave the turns at a depth as they are"],
    shared: ["claims among the children leave the turns among the roots as they are"],
  },
  "keeps one virtual time of a tenant for every level": {
    shared: ["a turn in one queue costs a tenant none in the other"],
  },
  "moves V back with a claim put back": inBoth(
    "a claim put back leaves the system's virtual time where it is: a newcomer is level, not ahead",
  ),
  "gives nothing back for a claim put back": inBoth(
    "a claim put back in the queue costs its tenant no turn",
  ),
  "gives a claim back for a caller that lost it to another at once": inBoth(
    "a claim put back by two instances at once is given back once",
  ),
};

const PAIRS: Record<keyof typeof WRONG_PAIRS, Refusal> = {
  "refuses a second mark under the row's own token": inBoth(
    "a holder may mark again under its own token, either way",
  ),
  "marks a running child alone": {
    shared: [
      "a resumed child that waits for its remote child leaves it the place, though its row says paused",
    ],
  },
  "takes a child's mark whatever its lease row says": {
    shared: [
      "a mark of a child's holder whose lease another one took changes nothing, before the next holder made any",
      "a mark that lands after a child's holder released the lease changes nothing for the next one",
    ],
  },
  "leaves the mark on a child that paused": {
    shared: [
      "a child that paused while it was marked as waiting is at work when an answer resumes it",
    ],
  },
  "forgets the last mark's token when a run pauses": ofEach(
    (kind) =>
      `a mark of before a ${kind}'s pause changes nothing after it, though no lease row says so`,
  ),
  "does not count a child an answer resumed": {
    shared: [
      "a paused child an answer resumed counts while its lease lives: it goes on at the cap, and no queued one starts",
    ],
  },
  "says there is no room beside a running row that waits or whose worker died": ofEach(
    (kind) =>
      `hasQueuedUnderCap of the ${kind} queue counts a ${kind} at work, and none that waits or whose worker died`,
  ),
  "looks for room in its own queue alone": {
    shared: [
      "hasQueuedUnderCap of the root queue counts a child at work, and none that waits or whose worker died",
      "hasQueuedUnderCap of the child queue counts a root at work, and none that waits or whose worker died",
    ],
  },
  "forgets in its retention a tenant ahead by less than a turn": {
    queue: [
      "the retention of ended roots leaves the turns where they were: a tenant ahead of the others stays ahead",
    ],
  },
  "forgets in its retention the virtual time of an idle level, not its tenants'": ofEach(
    (kind) =>
      `the retention that ends an idle level of the ${kind} queue takes its tenants too: all start level again`,
  ),
  "forgets in its retention a level something waits at": {
    queue: [
      "the retention of ended roots leaves the turns where they were: a tenant ahead of the others stays ahead",
    ],
  },
};

const NONE = { queue: [], children: [], shared: [] };
const WRONG = [
  ...Object.entries(WRONG_SHARES).map(([name, pair]) => ({ name, pair, by: SHARES })),
  ...Object.entries(WRONG_PAIRS).map(([name, pair]) => ({ name, pair, by: PAIRS })),
].map(({ name, pair, by }) => ({ name, pair, refusal: new Map(Object.entries(by)).get(name) }));

describe("#1616 R3: the contracts refuse a pair of queues that", () => {
  it.each(WRONG)("$name", async ({ pair, refusal }) => {
    const failed = await refusedBy(pair.Roots, pair.Children);

    const { queue, children, shared }: Required<Refusal> = { ...NONE, ...refusal };
    expect([...queue, ...children, ...shared].length).toBeGreaterThan(0);
    expect(failed.queue).toEqual(expect.arrayContaining(queue));
    expect(failed.children).toEqual(expect.arrayContaining(children));
    expect(failed.shared).toEqual(expect.arrayContaining(shared));
  });

  it("and no pair that is right", async () => {
    expect(
      await refusedBy(InMemoryRootExecutionQueueRepository, InMemoryChildExecutionQueueRepository),
    ).toEqual(NONE);
  });
});
