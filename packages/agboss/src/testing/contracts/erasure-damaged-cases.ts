import { expect } from "vitest";
import {
  CanaryLedger,
  SUBJECTS,
  type ErasureContractTarget,
  type ErasureWorld,
  type Subject,
} from "./erasure-data.js";
import type { ErasureCase } from "./erasure-cases.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, expectSame, inWorld, where } from "./erasure-world.js";

/**
 * The cases of a call whose stored record is damaged (#1843): valid JSON, but no call. Nobody can say which of its fields hold a
 * person's data, so an erasure takes it whole; until then it hides no other call from whoever lists them.
 */

/** A record in place of a planted call's: the call's name, and the JSON. */
type Damage = readonly [string, string];

/** Records of `subject` that are no call: a bare text, and an object without a call's fields. */
const noCallsOf = (subject: Subject, ledger: CanaryLedger): readonly Damage[] => [
  ["done", JSON.stringify(ledger.of(subject, "a bare text"))],
  ["failed", JSON.stringify({ card: ledger.of(subject, "an unknown field") })],
];

/** The same, and two that name their call but hold a text where a failure or a settlement belongs. */
const damagedOf = (subject: Subject, ledger: CanaryLedger): readonly Damage[] => [
  ...noCallsOf(subject, ledger),
  [
    "open-done",
    JSON.stringify(calledWith("open-done", "failure", ledger.of(subject, "a failure's text"))),
  ],
  [
    "open-failed",
    JSON.stringify(calledWith("open-failed", "settlement", ledger.of(subject, "a settlement"))),
  ],
];

/** What the damage leaves of a call: its name and status, and a text in `field`. */
const calledWith = (name: string, field: "failure" | "settlement", text: string) => ({
  ...{ name, status: OutboundCallStatus.Pending },
  [field]: text,
});

/** Damages calls of `subject` in the backend itself. A set that keeps calls and cannot do so fails: it proves nothing. */
async function damageCalls(
  world: ErasureWorld,
  { tenantId, rootExecutionId }: Subject,
  damages: readonly Damage[],
): Promise<void> {
  for (const [name, record] of damages) {
    if (world.damageOutboundCall === undefined)
      throw new Error("a set that keeps outbound calls gives its world `damageOutboundCall`");
    await world.damageOutboundCall({ tenantId, rootExecutionId, name }, record);
  }
}

const erasedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "#1843: a call's record that is valid JSON but no call goes whole with an erasure, whatever it holds, and is listed no more — another owner's stays as it was",
  run: () =>
    inWorld(target, async ({ world, ...rest }) => {
      const calls = world.stores.outboundCalls;
      const [subject, other] = SUBJECTS;
      if (calls === undefined || subject === undefined || other === undefined) {
        // no store of calls: nothing to damage, and the case proves nothing
        expect(calls).toBeUndefined();
        return;
      }
      await plantAll(world.stores, rest.ledger);
      const own = new CanaryLedger("damaged~");
      const others = new CanaryLedger("damaged~");
      await damageCalls(world, subject, damagedOf(subject, own));
      await damageCalls(world, other, damagedOf(other, others));
      const before = await world.rawRows();
      expect(hitsOf(before, own.all()), "the damaged records are in the rows").toHaveLength(4);

      await erased({ world, ...rest }, { tenantId: subject.tenantId, ownerId: subject.ownerId });

      const after = await world.rawRows();
      expectNone(where(hitsOf(after, own.all())), "a damaged record is still in the rows");
      expectSame(
        where(hitsOf(before, others.all())),
        where(hitsOf(after, others.all())),
        "another's damaged record touched",
      );
      const listed = await calls.findAllByTenantIdAndRootExecutionId(
        subject.tenantId,
        subject.rootExecutionId,
      );
      expect(listed.filter(({ unreadable }) => unreadable === true)).toStrictEqual([]);
    }),
});

const listedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "#1843: a call whose record is damaged hides no other from a listing: it is named and marked `unreadable`, nothing of its record is shown",
  run: () =>
    inWorld(target, async ({ world, ledger }) => {
      const calls = world.stores.outboundCalls;
      const [subject] = SUBJECTS;
      if (calls === undefined || subject === undefined) {
        expect(calls).toBeUndefined();
        return;
      }
      await plantAll(world.stores, ledger);
      const { tenantId, rootExecutionId } = subject;
      const list = () => calls.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
      const whole = (await list()).map(({ name, status }) => ({ name, status }));
      const own = new CanaryLedger("damaged~");
      await damageCalls(world, subject, noCallsOf(subject, own));

      const listed = await list();

      expect(listed.map(({ name, status }) => ({ name, status }))).toStrictEqual(whole);
      const marked = listed.filter(({ unreadable }) => unreadable === true);
      expect(marked.map(({ name }) => name).sort()).toStrictEqual(["done", "failed"]);
      for (const { text } of own.all()) expect(JSON.stringify(listed)).not.toContain(text);
    }),
});

/** The cases of a damaged call for `target`. */
export const erasureDamagedCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  erasedCase(target),
  listedCase(target),
];
