import { expect } from "vitest";
import type { EraseSelection } from "../../app/erase-types.js";
import {
  ACTORS,
  CanaryLedger,
  SUBJECTS,
  type Canary,
  type ErasureContractTarget,
} from "./erasure-data.js";
import { erasureAppCases } from "./erasure-app-cases.js";
import { erasureFaultCases } from "./erasure-fault-cases.js";
import { erasureOwnerlessCases } from "./erasure-ownerless-cases.js";
import { erasurePollCases } from "./erasure-poll-cases.js";
import { LATE_WRITERS, type LateWriter } from "./erasure-late.js";
import { LEASE_LATE_WRITERS } from "./erasure-late-leases.js";
import { STREAM_LATE_WRITERS } from "./erasure-late-stream.js";
import { plantAll } from "./erasure-plant.js";
import { actorBearingOf, gapsOf, hitsOf, undeclaredIn } from "./erasure-sweep.js";
import { erased, expectNone, expectSame, inWorld, treeCanaries, where } from "./erasure-world.js";

/**
 * The cases of the erasure contract (#1472): "erased" is a claim about every store, the ones written next year included, and
 * only a test that reads the raw rows keeps it true. A canary is planted in every field of every record a store can hold, for
 * two tenants, two owners each and two actors; one of them is erased (an actor: anonymised) and the backend's own rows — not
 * its API — are read: the subject's canary is nowhere, every other canary is where it was.
 */

/** One case: its name, its body, and — when set — why it is known to fail until a decision lands. */
export interface ErasureCase {
  readonly name: string;
  readonly run: () => Promise<void>;
  /** The open question it waits for (`q-1472`): the case is registered as one that must fail, so it is never green by accident. */
  readonly knownFailing?: string;
}

/**
 * A raw-row column the contract's plan cannot reach through the stores' API, with the reason — reviewed, never silent. A
 * target's own set (`ErasureContractTarget.unplantable`) adds the columns of a backend whose collections are named otherwise.
 */
export const UNPLANTABLE: ReadonlyMap<string, string> = new Map([
  [
    "pauses.resolution",
    "a PauseResolution code (replied, cancelled, expired …): a fixed enum, no text a person wrote can be in it",
  ],
  [
    "pause_notices.problem",
    "the fixed code of the last failure (never a message): set by a failed delivery of a notice, no text a person wrote can be in it",
  ],
]);

/** The columns the plan of `target` is excused from: the contract's own (SQLite names) and the target's, by its own names. */
export const unplantableOf = (target: ErasureContractTarget): ReadonlySet<string> =>
  new Set([...UNPLANTABLE.keys(), ...(target.unplantable?.keys() ?? [])]);

/** Where each scope's canaries are expected gone: a tenant's, an owner's (one owner id of two tenants), a thread's. */
const SCOPES: readonly {
  readonly name: string;
  readonly selection: EraseSelection;
  readonly gone: (who: string) => boolean;
}[] = [
  { name: "a tenant's", selection: { tenantId: "t-a" }, gone: (who) => who.startsWith("t-a/") },
  {
    name: "an owner's (the same owner id in another tenant is another owner)",
    selection: { tenantId: "t-a", ownerId: "o-1" },
    gone: (who) => who === "t-a/o-1",
  },
  {
    name: "a thread's",
    selection: { tenantId: "t-a", threadId: "thread-t-a-o-1" },
    gone: (who) => who === "t-a/o-1",
  },
];

const scopeCase = (target: ErasureContractTarget, scope: (typeof SCOPES)[number]): ErasureCase => ({
  name: `${scope.name} erasure leaves none of its canaries in the raw rows and every other's where they were`,
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const before = await world.world.rawRows();
      const said = await erased(world, scope.selection);
      const after = await world.world.rawRows();
      const erasedOnes = treeCanaries(world.ledger, scope.gone);
      const others = treeCanaries(world.ledger, (who) => !scope.gone(who));
      const identities = actorBearingOf(world.world.stores);
      expectNone(
        where(
          hitsOf(after, erasedOnes).filter(
            (hit) => !said.has(hit.collection) && !identities.has(hit.collection),
          ),
        ),
        "still in the rows, and the report does not say it cannot select them",
      );
      expectSame(
        where(hitsOf(before, others)),
        where(hitsOf(after, others)),
        "another's rows touched",
      );
    }),
});

/** An actor-bearing row is never excused by `notSelected`: an identity that outlives its erasure is a leak. */
const strictCase = (
  target: ErasureContractTarget,
  scope: (typeof SCOPES)[number],
): ErasureCase => ({
  name: `${scope.name} erasure leaves no row that names an actor or holds free text of its scope, said in the report or not`,
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      await erased(world, scope.selection);
      const identities = actorBearingOf(world.world.stores);
      const left = hitsOf(
        await world.world.rawRows(),
        treeCanaries(world.ledger, scope.gone),
      ).filter((hit) => identities.has(hit.collection));
      expectNone(where(left), "an actor-bearing row of the erased scope is left");
    }),
});

const actorCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an actor's anonymisation leaves its id nowhere in the raw rows, every other actor's id and every other canary where they were",
  run: () =>
    inWorld(target, async (world) => {
      const { pausedExecutions, executionHistory } = world.world.stores;
      if (pausedExecutions === undefined && executionHistory === undefined) {
        // no pause and no history: nothing the plan can name an actor in, and the case proves nothing
        expect(pausedExecutions).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const [subject] = ACTORS;
      if (subject === undefined) throw new Error("the contract has no actor");
      const actorCanaries = (own: boolean): Canary[] =>
        ACTORS.filter((one) => (one === subject) === own).map((one) => ({
          subject: "actor",
          field: `actor of ${one.tenantId}`,
          text: one.actorId,
        }));
      const before = await world.world.rawRows();
      await erased(world, { tenantId: subject.tenantId, actorId: subject.actorId });
      const after = await world.world.rawRows();
      expect(
        where(hitsOf(before, actorCanaries(true))),
        "the plan names this actor somewhere, or the case proves nothing",
      ).not.toStrictEqual([]);
      expectNone(where(hitsOf(after, actorCanaries(true))), "still in the rows");
      const kept = [...actorCanaries(false), ...treeCanaries(world.ledger, () => true)];
      expectSame(where(hitsOf(before, kept)), where(hitsOf(after, kept)), "another's rows touched");
    }),
});

const planCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "the plan plants a canary in every payload and identity column the data map names, each read back from the raw rows",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const rows = await world.world.rawRows();
      const unseen = world.ledger
        .all()
        .filter((canary) => hitsOf(rows, [canary]).length === 0)
        .map((canary) => `${canary.field} of ${canary.subject}`);
      expectNone(unseen, "planted through the API and not in any raw row");
      expectNone(
        gapsOf(world.world.stores, rows, unplantableOf(target)),
        "the data map calls these columns personal and the plan plants nothing in them",
      );
    }),
});

/**
 * No raw row, before or after an erasure and an actor's anonymisation, is in a collection no data map declares or has a
 * column no data map declares (a store that grows a column without a kind fails here, on a backend with no column catalog).
 */
const undeclaredCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "no undeclared collection or column: every raw row, before and after an erasure and an anonymisation, is in a declared collection and holds declared columns only",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const before = await world.world.rawRows();
      expect(before.length, "the plan wrote nothing, the case proves nothing").toBeGreaterThan(0);
      const [subject] = ACTORS;
      if (subject === undefined) throw new Error("the contract has no actor");
      await erased(world, { tenantId: "t-a", ownerId: "o-1" });
      await erased(world, { tenantId: subject.tenantId, actorId: subject.actorId });
      const after = await world.world.rawRows();
      expectNone(
        undeclaredIn(world.world.stores, [...before, ...after]),
        "in the raw rows and in no data map",
      );
    }),
});

/** An instance frozen inside a write when its tree's owner is erased: when it thaws, the write leaves nothing in the rows. */
const lateCase = (target: ErasureContractTarget, writer: LateWriter): ErasureCase => ({
  name: `${writer.name}, written by an instance frozen when its owner's erasure ran, leaves nothing in the rows when it thaws`,
  run: () =>
    inWorld(target, async (world) => {
      const leases = await plantAll(world.world.stores, world.ledger);
      const subject = SUBJECTS[0];
      const lease = subject === undefined ? undefined : leases.get(subject.rootExecutionId);
      if (subject === undefined || lease === undefined)
        throw new Error("the plan has no first tree");
      await erased(world, { tenantId: subject.tenantId, ownerId: subject.ownerId });
      const late = new CanaryLedger("late~");
      // a refusal is the right answer; what it must not do is leave the value behind
      await writer
        .run({ stores: world.world.stores, subject, lease, ledger: late })
        .catch(() => undefined);
      expectNone(
        where(hitsOf(await world.world.rawRows(), late.all())),
        "written after the erasure",
      );
    }),
});

/** Every case of the erasure contract for `target`. */
export const erasureCases = (
  target: ErasureContractTarget,
  withFaults = true,
): readonly ErasureCase[] => [
  planCase(target),
  undeclaredCase(target),
  ...SCOPES.map((scope) => scopeCase(target, scope)),
  ...SCOPES.slice(1).map((scope) => strictCase(target, scope)),
  actorCase(target),
  ...erasureOwnerlessCases(target),
  ...erasurePollCases(target),
  ...(withFaults
    ? [
        ...[...LATE_WRITERS, ...LEASE_LATE_WRITERS, ...STREAM_LATE_WRITERS].map((writer) =>
          lateCase(target, writer),
        ),
        ...erasureFaultCases(target),
        ...erasureAppCases(target),
      ]
    : []),
];
