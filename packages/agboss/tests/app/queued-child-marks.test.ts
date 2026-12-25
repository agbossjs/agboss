/**
 * #1859, #1861 — a child that any instance runs, in a tree that is paused, stopped or cancelled: once the request was accepted
 * no step of any member starts, wherever it runs. A paused tree rests until it is unpaused, then goes on and charges once. A
 * stopped one ends as stopped and nothing of it is undone; a cancelled one gives every deposit back once. On both built-in
 * stores, two instances and a virtual clock; the child is a child of the root, or a child of a child on another worker.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  ask,
  bothReady,
  claimsOf,
  countOf,
  ENDS,
  followed,
  gateOf,
  nameOf,
  pass,
  passUntil,
  PAUSES,
  recordOf,
  started,
  STORES,
  THREAD,
  type Asked,
  type Store,
} from "./fixtures/queued-child.js";
import {
  ChildStart,
  GrandchildStart,
  queued,
  resetQueued,
} from "./fixtures/queued-child.workflow.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";

sqliteFilePerTest();
beforeEach(resetQueued);
afterEach(() => {
  vi.restoreAllMocks();
});

const SHAPES = [
  { shape: "a child", start: ChildStart, members: ["root", "leaf"] },
  { shape: "a child of a child", start: GrandchildStart, members: ["root", "middle", "leaf"] },
] as const;
type Shape = (typeof SHAPES)[number];

/** When the request comes: beside the queued child, or in its step, which ends before or after its worker's look (10 s). */
const MOMENTS = [
  "while the child is queued",
  "in its step, which ends before the look",
  "in its step, which ends after the look",
] as const;
type Moment = (typeof MOMENTS)[number];

interface Site {
  readonly store: Store;
  readonly shape: Shape;
  readonly asked: Asked;
  readonly moment: Moment;
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
}

/** The tree asked at the moment, everything that follows from it done; what had run when it was asked. */
async function askedAt({ store, shape, asked, moment, apps, clock }: Site) {
  const isQueued = moment === "while the child is queued";
  const [first, second] = await bothReady(apps);
  const claims = claimsOf(store, true);
  const step = gateOf();
  if (isQueued) {
    // the leaf's parent queues it from its deposit on
    const above = shape.members.at(-2) ?? "root";
    queued.during.set(`${above}-deposit`, () => {
      claims.isOpen = false;
      claims.saved = 0;
      return Promise.resolve();
    });
  } else queued.during.set("first", () => step.opened);
  const call = started(first, shape.start);
  await until(
    () => (isQueued ? !claims.isOpen && claims.saved > 0 : queued.ran.includes("first")),
    "the child at the moment of the request",
  );
  const before = [...queued.ran];
  const answer = followed(ask(second, asked));
  await settle();
  if (moment === "in its step, which ends after the look") await pass(clock, 2);
  step.open();
  claims.isOpen = true;
  await pass(clock, 12);
  expect(answer.status()).not.toContain("threw");
  return { call, claims, before, first, second };
}

const cases = (requests: readonly Asked[]) =>
  SHAPES.flatMap((shape) =>
    requests.flatMap((asked) =>
      MOMENTS.map((moment) => ({
        name: `${shape.shape}, ${nameOf(asked)} ${moment}`,
        shape,
        asked,
        moment,
      })),
    ),
  );

describe.each(STORES)(
  "#1859: a queued child in a tree asked to rest or to end ($store)",
  (store) => {
    const test = testWith(store.application, { storage: "listed", instances: 2 });

    test.for(cases(PAUSES))(
      "$name: parked, and finished once unpaused",
      async (each, { apps, clock }) => {
        const { call, claims, before, first, second } = await askedAt({
          ...each,
          store,
          apps,
          clock,
        });

        expect(call.status()).toBe("paused");
        expect(queued.ran).toEqual(before);
        expect(claims.claims).toBeLessThan(8);

        const unpaused = followed(first.unpause(THREAD));
        // the parent's look is a second apart: an unpaused child waits for no longer pace than that, at any depth
        expect(await passUntil(clock, () => unpaused.status() !== "pending")).toBeLessThan(15);
        expect(unpaused.status()).toBe("finished");
        expect(await recordOf(second)).toBe("answered");
        for (const name of ["charged", "last", "received"])
          expect([name, countOf(name)]).toEqual([name, 1]);
        for (const where of each.shape.members) expect(countOf(`${where}-refund`)).toBe(0);
      },
    );

    test.for(cases(ENDS))("$name: ended as asked", async (each, { apps, clock }) => {
      const { call, claims, before, second } = await askedAt({ ...each, store, apps, clock });
      const isStop = each.asked.kind === "stop";

      expect(call.status()).toBe(isStop ? "stopped" : "cancelled");
      expect(await recordOf(second)).toBe(isStop ? "stopped" : "cancelled");
      const after = queued.ran.slice(before.length);
      expect(after.filter((name) => !name.endsWith("-refund"))).toEqual([]);
      for (const where of each.shape.members)
        expect([where, countOf(`${where}-refund`)]).toEqual([
          where,
          isStop ? 0 : countOf(`${where}-deposit`),
        ]);
      expect(claims.claims).toBeLessThan(8);
    });
  },
);
