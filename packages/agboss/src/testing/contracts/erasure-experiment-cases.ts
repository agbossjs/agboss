import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import type { EraseSelection } from "../../app/erase-types.js";
import type {
  ExperimentRepository,
  StickyPin,
} from "../../infrastructure/experiment.repository.js";
import type { ErasureCase } from "./erasure-cases.js";
import { SUBJECTS, type ErasureContractTarget, type Subject } from "./erasure-data.js";
import { crashing } from "./erasure-fault-cases.js";
import { plantAll } from "./erasure-plant.js";
import { erasureShadowCases } from "./erasure-shadow-cases.js";
import { erased, inWorld, type Case } from "./erasure-world.js";
import { pinOf } from "./experiment-data.js";

/**
 * The sticky pins of experiments in an erasure (#1665): each kind of pin goes with the scope it names and with no other, and a
 * pin is written only while its source's tree and scope are clear — in the transaction that writes it, so no pin is ever left
 * behind an erasure that answered `completed`.
 */

const EXPERIMENT = "exp-kinds";

/** The three pins one subject can have, each with exactly the keys its kind keeps. */
const pinsOf = ({ tenantId, ownerId, threadId }: Subject): Record<string, StickyPin> => ({
  thread: pinOf(threadId, "v1", { tenantId, ownerId, threadId, experimentId: EXPERIMENT }),
  owner: pinOf(ownerId, "v1", {
    tenantId,
    ownerId,
    threadId: undefined,
    kind: "owner",
    experimentId: EXPERIMENT,
  }),
  tenant: pinOf(tenantId, "v1", {
    tenantId,
    threadId: undefined,
    kind: "tenant",
    experimentId: EXPERIMENT,
  }),
});

const nameOf = (subject: Subject, kind: string): string =>
  kind === "tenant"
    ? `${subject.tenantId} tenant`
    : `${subject.tenantId}/${subject.ownerId} ${kind}`;

/** A tree of `subject` that no erasure has met: a source that only its keys can refuse. */
const newTreeOf = (subject: Subject) => ({
  rootExecutionId: `new-${subject.rootExecutionId}`,
  ownerId: subject.ownerId,
  threadId: subject.threadId,
});

/** The pins that are kept, by whose and which kind. */
async function keptPins(store: ExperimentRepository): Promise<readonly string[]> {
  const kept = new Set<string>();
  for (const subject of SUBJECTS)
    for (const [kind, pin] of Object.entries(pinsOf(subject)))
      if ((await store.findPin(pin)) !== undefined) kept.add(nameOf(subject, kind));
  return [...kept].sort();
}

/** A case on a world whose set has an experiment store, its pins planted; a set without one has no pin to erase. */
const pinCase = (
  target: ErasureContractTarget,
  name: string,
  body: (world: Case, store: ExperimentRepository) => Promise<void>,
): ErasureCase => ({
  name,
  run: () =>
    inWorld(target, async (world) => {
      const store = world.world.stores.experiments;
      if (store === undefined) {
        expect(store).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      for (const subject of SUBJECTS)
        for (const pin of Object.values(pinsOf(subject)))
          expect(await store.pin(pin, newTreeOf(subject))).toMatchObject({ kind: "pinned" });
      await body(world, store);
    }),
});

const SCOPES: readonly {
  readonly name: string;
  readonly selection: EraseSelection;
  readonly gone: readonly string[];
}[] = [
  {
    name: "a thread's erasure takes the pin of the thread, never its owner's or its tenant's",
    selection: { tenantId: "t-a", threadId: "thread-t-a-o-1" },
    gone: ["t-a/o-1 thread"],
  },
  {
    name: "an owner's erasure takes the owner's pin and the pins of the owner's threads, never its tenant's",
    selection: { tenantId: "t-a", ownerId: "o-1" },
    gone: ["t-a/o-1 owner", "t-a/o-1 thread"],
  },
  {
    name: "a tenant's erasure takes every pin of the tenant",
    selection: { tenantId: "t-a" },
    gone: ["t-a tenant", "t-a/o-1 owner", "t-a/o-1 thread", "t-a/o-2 owner", "t-a/o-2 thread"],
  },
];

const [FIRST, SECOND] = SUBJECTS;

/** What pinning `subject`'s new thread answers for a source with `rootExecutionId`. */
const pinned = async (store: ExperimentRepository, subject: Subject, rootExecutionId: string) => {
  const threadId = `${subject.threadId}-next`;
  const { tenantId, ownerId } = subject;
  const pin = pinOf(threadId, "v1", { tenantId, ownerId, threadId, experimentId: EXPERIMENT });
  const { kind } = await store.pin(pin, { rootExecutionId, ownerId, threadId });
  return { kind, isKept: (await store.findPin(pin)) !== undefined };
};

const ERASED = { kind: "erased", isKept: false };
const PINNED = { kind: "pinned", isKept: true };

/** The cases of the sticky pins for `target`. */
export const erasureExperimentCases = (target: ErasureContractTarget): readonly ErasureCase[] => {
  if (FIRST === undefined || SECOND === undefined) throw new Error("the plan has no two subjects");
  return [
    ...erasureShadowCases(target),
    ...SCOPES.map(({ name, selection, gone }) =>
      pinCase(target, `sticky pins: ${name}`, async (world, store) => {
        const before = await keptPins(store);
        await erased(world, selection);
        expect(await keptPins(store)).toStrictEqual(before.filter((one) => !gone.includes(one)));
      }),
    ),
    pinCase(
      target,
      "sticky pins: none is written for a source whose scope an unfinished erasure covers, another owner's is",
      async (world, store) => {
        await expect(
          eraseDataIn(crashing(world, 0), { tenantId: FIRST.tenantId, ownerId: FIRST.ownerId }),
        ).rejects.toThrow("the instance died");
        expect(await pinned(store, FIRST, "new-tree")).toStrictEqual(ERASED);
        expect(await pinned(store, SECOND, "other-tree")).toStrictEqual(PINNED);
      },
    ),
    pinCase(
      target,
      "sticky pins: none is written for a source whose tree was erased, though the erasure is over; a new tree of the owner is pinned",
      async (world, store) => {
        await erased(world, { tenantId: FIRST.tenantId, ownerId: FIRST.ownerId });
        expect(await pinned(store, FIRST, FIRST.rootExecutionId)).toStrictEqual(ERASED);
        expect(await pinned(store, FIRST, "tree-after-the-erasure")).toStrictEqual(PINNED);
      },
    ),
    pinCase(
      target,
      "sticky pins: a source that names no owner is refused by the owner its tree was started for",
      async (world, store) => {
        await expect(
          eraseDataIn(crashing(world, 0), { tenantId: FIRST.tenantId, ownerId: FIRST.ownerId }),
        ).rejects.toThrow("the instance died");
        const pin = pinOf("thread-unnamed", "v1", {
          tenantId: FIRST.tenantId,
          experimentId: EXPERIMENT,
        });
        expect(await store.pin(pin, { rootExecutionId: FIRST.rootExecutionId })).toStrictEqual({
          kind: "erased",
        });
        expect(await store.findPin(pin)).toBeUndefined();
      },
    ),
  ];
};
