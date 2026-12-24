/**
 * #1520: a pause store that loses whom a pause is for — on one write, on one read, or in one compare-and-set — fails the
 * paused-execution contract, and by the case of that very write or read. A lost group fails open: a question for a team becomes one
 * that anybody approves. Each wrong store is the in-memory one with one thing broken; the last test proves that it is.
 */
import { describe, expect, it } from "vitest";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import type { PauseSeen } from "../../../src/infrastructure/pause-notices.js";
import type { PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { TEST_START, VirtualClock } from "../../../src/testing/clock.js";
import { ASSIGNMENT_CASES } from "../../../src/testing/contracts/paused-execution-assignment.cases.js";

type Store = InMemoryPausedExecutionRepository;
type Method = keyof Store;
type Fields = Readonly<Record<string, unknown>>;
type Call = (...args: unknown[]) => unknown;
type Spoil = (store: Store) => void;

const GROUPS = ["assigneeGroups"];
const ORG = ["assigneeOrgId"];
const BOTH = [...GROUPS, ...ORG];

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null;

function without(value: unknown, keys: readonly string[]): unknown {
  if (!isFields(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

/** `method` of `target` as a call, bound; and its replacement. */
function wrap(target: object, method: string, around: (own: Call) => Call): void {
  const own: unknown = Reflect.get(target, method);
  if (typeof own !== "function") throw new Error(`the store has no ${method}`);
  Reflect.set(
    target,
    method,
    around((...args) => Reflect.apply(own, target, args) as unknown),
  );
}

/** What the store's one row writer is asked to write, as `spoiled` changes it. */
const writing =
  (spoiled: (pause: unknown) => unknown) =>
  (own: Call): Call =>
  (tenantId, pauseId, plan) =>
    own(tenantId, pauseId, (now: unknown) => {
      const planned =
        typeof plan === "function" ? (Reflect.apply(plan, undefined, [now]) as unknown) : undefined;
      if (!isFields(planned)) return planned;
      const inserted =
        planned.inserted === undefined ? {} : { inserted: spoiled(planned.inserted) };
      return { ...planned, pause: spoiled(planned.pause), ...inserted };
    });

const bookOf = (store: Store): object => {
  const book: unknown = Reflect.get(store, "book");
  if (!isFields(book)) throw new Error("the store has no book");
  return book;
};

/** Whatever `method` writes is written without `keys`. */
const loses =
  (method: Method, keys: readonly string[] = BOTH): Spoil =>
  (store) => {
    let isIn = false;
    const spoiled = (pause: unknown) => (isIn ? without(pause, keys) : pause);
    wrap(bookOf(store), "change", writing(spoiled));
    wrap(store, method, (own) => (...args) => {
      isIn = true;
      try {
        // the store writes before it returns its promise
        return own(...args);
      } finally {
        isIn = false;
      }
    });
  };

/** The chain of custody is written without `keys`. */
const trailLoses =
  (keys: readonly string[]): Spoil =>
  (store) => {
    const cut = (pause: unknown): unknown =>
      isFields(pause) && Array.isArray(pause.trail)
        ? { ...pause, trail: pause.trail.map((entry) => without(entry, keys)) }
        : pause;
    wrap(bookOf(store), "change", writing(cut));
  };

/** What `method` reads comes back without the groups and the organisation. */
const readsWithout =
  (method: Method): Spoil =>
  (store) => {
    const cut = (found: unknown): unknown => {
      if (Array.isArray(found)) return found.map((one) => without(one, BOTH));
      if (isFields(found) && Array.isArray(found.pauses))
        return { ...found, pauses: found.pauses.map((one) => without(one, BOTH)) };
      return without(found, BOTH);
    };
    wrap(
      store,
      method,
      (own) =>
        async (...args) =>
          cut(await own(...args)),
    );
  };

/** The check of `method` does not compare `keys`: the `seen` it is given has the pause's own. */
const blind =
  (method: Method, at: number, keys: readonly string[]): Spoil =>
  (store) => {
    const patched = (seen: unknown, now: PauseRecord): unknown => {
      const own = Object.entries(now).filter(([key]) => keys.includes(key));
      return { ...(without(seen, keys) as PauseSeen), ...Object.fromEntries(own) };
    };
    wrap(store, method, (own) => async (...args) => {
      const now = await store.findByTenantIdAndPauseId(String(args[0]), String(args[1]));
      const given = args[at];
      if (now !== undefined && isFields(given))
        args[at] =
          "seen" in given ? { ...given, seen: patched(given.seen, now) } : patched(given, now);
      return own(...args);
    });
  };

/** Each wrong store, and the case that must catch it. */
const WRONG: readonly (readonly [string, Spoil, string])[] = [
  ["loses both when it is marked sent", loses("markSentByTenantIdAndPauseId"), "marking it sent"],
  [
    "loses both on a timeout change",
    loses("changeTimeoutByTenantIdAndPauseId"),
    "a timeout change leaves",
  ],
  ["loses both on a poll's claim", loses("claimPoll"), "a poll's claim"],
  ["loses both when a poll waits on", loses("reschedulePoll"), "a poll that goes on waiting"],
  ["loses both on a poll's release", loses("releasePoll"), "a poll's release"],
  ["loses both on a reminder", loses("remindByTenantIdAndPauseId"), "a reminder"],
  ["loses both on a hold's lift", loses("shiftForHoldByTenantIdAndPauseId"), "a hold's lift"],
  [
    "loses both on a decision at once",
    loses("decideByTenantIdAndPauseId"),
    "a channel's decision at once leaves",
  ],
  ["loses both on an answer", loses("resolveByTenantIdAndPauseId"), "an answer leaves"],
  [
    "loses both on a poll's answer",
    loses("resolveOnPollByTenantIdAndPauseId"),
    "a poll's answer leaves",
  ],
  ["loses both on the take", loses("markTakenByTenantIdAndPauseId"), "the take of its answer"],
  [
    "loses both on a late close",
    loses("closeUntakenByTenantIdAndPauseId"),
    "the close of an answer nobody took",
  ],
  ["loses both on a cancellation", loses("cancelByTenantIdAndPauseId"), "a cancellation"],
  ["loses both on its expiry", loses("expireByTenantIdAndPauseId"), "its expiry"],
  [
    "loses the organisation in place",
    loses("reassignByTenantIdAndPauseId", ORG),
    "a pause reassigned in place",
  ],
  [
    "loses the groups in place",
    loses("reassignByTenantIdAndPauseId", GROUPS),
    "a pause reassigned in place",
  ],
  [
    "loses both when it is replaced",
    loses("reassignByTenantIdAndPauseId"),
    "a replacement by another pause",
  ],
  ["loses the organisation in the trail", trailLoses(ORG), "a pause reassigned in place"],
  ["loses the groups in the trail", trailLoses(GROUPS), "a pause reassigned in place"],
  ["reads neither by id", readsWithout("findByTenantIdAndPauseId"), "the read by its id"],
  [
    "reads neither in the tree",
    readsWithout("findAllByTenantIdAndRootExecutionId"),
    "the read of its tree",
  ],
  [
    "reads neither in a tenant's page",
    readsWithout("findPageByTenantId"),
    "the read of a tenant's page",
  ],
  [
    "reads neither in every tenant's page",
    readsWithout("findPageOfAllTenants"),
    "the read of every tenant's page",
  ],
  ["reads neither in the due polls", readsWithout("findDuePolls"), "the read of the due polls"],
  [
    "reads neither in the expired ones",
    readsWithout("findPendingByExpiresAtBefore"),
    "the read of the expired ones",
  ],
  [
    "reads neither in the due reminders",
    readsWithout("findPendingByRemindAtBefore"),
    "the read of the due reminders",
  ],
  ["reads neither in the open ones", readsWithout("findOpenAfter"), "the read of the open ones"],
  [
    "reads neither in the closed ones",
    readsWithout("findClosedByResolvedAtBefore"),
    "the read of the closed ones",
  ],
  [
    "reads neither in the unsent ones",
    readsWithout("findPendingUnsentReassignedBefore"),
    "the read of the replacements",
  ],
  [
    "reads neither by step key",
    readsWithout("findByTenantIdAndRootExecutionIdAndStepKey"),
    "the read by its step key",
  ],
  [
    "reads neither on a second try",
    readsWithout("findOrCreateByStepKey"),
    "the read by a step's second try",
  ],
  [
    "answers whatever the groups",
    blind("resolveByTenantIdAndPauseId", 5, GROUPS),
    "an answer over",
  ],
  [
    "answers whatever the organisation",
    blind("resolveByTenantIdAndPauseId", 5, ORG),
    "an answer over",
  ],
  [
    "takes a poll whatever the groups",
    blind("resolveOnPollByTenantIdAndPauseId", 7, GROUPS),
    "a poll's answer over",
  ],
  [
    "takes a poll whatever the organisation",
    blind("resolveOnPollByTenantIdAndPauseId", 7, ORG),
    "a poll's answer over",
  ],
  [
    "reassigns whatever the groups",
    blind("reassignByTenantIdAndPauseId", 2, GROUPS),
    "a reassignment in place over",
  ],
  [
    "reassigns whatever the organisation",
    blind("reassignByTenantIdAndPauseId", 2, ORG),
    "a reassignment to another pause over",
  ],
  [
    "changes a timeout whatever the groups",
    blind("changeTimeoutByTenantIdAndPauseId", 2, GROUPS),
    "a timeout change over",
  ],
  [
    "changes a timeout whatever the organisation",
    blind("changeTimeoutByTenantIdAndPauseId", 2, ORG),
    "a timeout change over",
  ],
  [
    "decides whatever the groups",
    blind("decideByTenantIdAndPauseId", 4, GROUPS),
    "a channel's decision at once over",
  ],
  [
    "decides whatever the organisation",
    blind("decideByTenantIdAndPauseId", 4, ORG),
    "a channel's decision at once over",
  ],
];

/** The names of the cases a store fails, both instances of a case being the one store. */
async function failedBy(spoil: Spoil): Promise<readonly string[]> {
  const failed: string[] = [];
  for (const { name, run } of ASSIGNMENT_CASES) {
    const store = new InMemoryPausedExecutionRepository();
    spoil(store);
    const clock = new VirtualClock(new Date(TEST_START));
    await run({ clock, first: store, second: store }).catch(() => failed.push(name));
  }
  return failed;
}

describe("#1520: a store that loses whom a pause is for fails the contract", () => {
  it("the store with nothing broken passes every case", async () => {
    expect(await failedBy(() => undefined)).toEqual([]);
  });

  it.each(WRONG)("one that %s", async (_what, spoil, caughtBy) => {
    expect(await failedBy(spoil)).toContainEqual(expect.stringContaining(`#1520: ${caughtBy}`));
  });

  it("each case catches a wrong store: none of them passes whatever the store does", async () => {
    const caught = new Set<string>();
    for (const [, spoil] of WRONG) for (const name of await failedBy(spoil)) caught.add(name);
    const idle = ASSIGNMENT_CASES.map(({ name }) => name).filter((name) => !caught.has(name));
    expect(idle).toEqual([]);
  });
});
