import { expect } from "vitest";
import { ACTORS, SUBJECTS, type Canary, type ErasureContractTarget } from "./erasure-data.js";
import type { ErasureCase } from "./erasure-cases.js";
import { plantAll } from "./erasure-plant.js";
import { answeredPoll, claimedPoll, polledActorOf } from "./erasure-plant-polls.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, expectSame, inWorld, treeCanaries, where } from "./erasure-world.js";

/**
 * The polled actor's cases of the erasure contract (#1520 on #1472's raw-row sweep): the person a channel's `poll()`
 * verified is an identity like any actor — kept in the rows when the store is given it, gone from every raw row when that
 * actor is anonymised, and never written back raw by a poll answered after the anonymisation (the write guard).
 */

/** The polled actor of `tenantId` as a canary the sweep reads. */
const polledCanary = (tenantId: string): Canary => ({
  subject: "actor",
  field: `polled actor of ${tenantId}`,
  text: polledActorOf(tenantId),
});

/** Every planted actor's id but `polled` of `tenantId`, as canaries: what an anonymisation of it leaves where it was. */
const othersThan = (tenantId: string): Canary[] => [
  ...ACTORS.map((one) => ({
    subject: "actor",
    field: `actor of ${one.tenantId}`,
    text: one.actorId,
  })),
  ...["t-a", "t-b"].filter((one) => one !== tenantId).map(polledCanary),
];

const anonymisedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a poll's actor (resolveOnPoll…, #1520) is kept in the raw rows, and erasing that actor removes it from every row — every other actor and canary where they were",
  run: () =>
    inWorld(target, async (world) => {
      const { pausedExecutions } = world.world.stores;
      if (pausedExecutions === undefined) {
        // no pause store: nothing a poll can name an actor in, and the case proves nothing
        expect(pausedExecutions).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const subject = polledCanary("t-a");
      const before = await world.world.rawRows();
      await erased(world, { tenantId: "t-a", actorId: subject.text });
      const after = await world.world.rawRows();
      expect(
        where(hitsOf(before, [subject])),
        "the store keeps the actor resolveOnPoll was given (or the case proves nothing)",
      ).not.toStrictEqual([]);
      expectNone(where(hitsOf(after, [subject])), "the polled actor is still in the rows");
      const kept = [...othersThan("t-a"), ...treeCanaries(world.ledger, () => true)];
      expectSame(where(hitsOf(before, kept)), where(hitsOf(after, kept)), "another's rows touched");
    }),
});

const guardedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a poll answered after its actor was anonymised writes the pseudonym, never the raw id (the agboss_actor_rewrites write guard)",
  run: () =>
    inWorld(target, async (world) => {
      const { pausedExecutions } = world.world.stores;
      const [subject] = SUBJECTS;
      if (pausedExecutions === undefined || subject === undefined) {
        expect(pausedExecutions).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const actorId = polledActorOf(subject.tenantId);
      // a poll claimed before the erasure and answered after it: the instance had read the actor from its channel
      const claimed = await claimedPoll(pausedExecutions, subject, "polled-late", "polled late");
      expect(claimed, "the store claims a due poll (or the case proves nothing)").toBeDefined();
      await erased(world, { tenantId: subject.tenantId, actorId });
      const answered = await answeredPoll(pausedExecutions, subject, "polled-late", actorId);
      expect(answered?.answer?.actor?.id).toBeTypeOf("string");
      expect(answered?.answer?.actor?.id).not.toBe(actorId);
      expectNone(
        where(hitsOf(await world.world.rawRows(), [polledCanary(subject.tenantId)])),
        "a raw id written back after its anonymisation",
      );
    }),
});

/** The polled actor's cases for `target`. */
export const erasurePollCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  anonymisedCase(target),
  guardedCase(target),
];
