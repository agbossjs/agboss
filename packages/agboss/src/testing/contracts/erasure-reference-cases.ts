import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import { newPauseId } from "../../infrastructure/pause-record.js";
import { seenOf } from "../../infrastructure/pause-seen.js";
import type { ErasureCase } from "./erasure-cases.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import {
  answered,
  foundPause,
  LISTENING,
  movedInPlace,
  plantLogs,
  pseudonymIn,
  referenceOf,
  sentPause,
  withPauses,
} from "./erasure-reference-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { NINE } from "./paused-execution-data.js";
import { erased, expectNone, where, type Case } from "./erasure-world.js";

/**
 * The reference a channel gave a pause (`externalRef`, #1471) in the erasure contract: it may name the person the pause was asked
 * of, so an actor's anonymisation removes it from every closed pause that actor answered or was assigned to — the row, its
 * notices, its trail, the answer log, the history — and no later write brings it back. An open pause keeps the one it is
 * answered by, the report says so, and it goes when the pause closes.
 */

const rowsWith = async (world: Case, name: string): Promise<string[]> =>
  where(hitsOf(await world.world.rawRows(), [referenceOf(name)]));

const expectPlanted = async (world: Case, name: string): Promise<void> => {
  expect(
    await rowsWith(world, name),
    `the store keeps the reference ${name}, or the case proves nothing`,
  ).not.toStrictEqual([]);
};

const closedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an actor's anonymisation removes the external reference of the closed pauses it answered or was assigned to — row, trail and queued notices — and of no other pause",
  run: () =>
    withPauses(target, async (world, asked) => {
      const { pauses, subject, x, y } = asked;
      await answered(pauses, await sentPause(asked, "assigned", [x, y]), y);
      // answered by x, whom neither the pause nor its notices name: it was asked of nobody in particular, then of y
      const moved = await sentPause(asked, "answerer");
      await movedInPlace(pauses, moved, [y]);
      await answered(pauses, await foundPause(pauses, moved.tenantId, moved.pauseId), x);
      // closed before the reference was removed with the actor: the row names the pseudonym only
      const earlier = pseudonymIn(world, subject.tenantId, x);
      await answered(pauses, await sentPause(asked, "earlier", [earlier, y]), y);
      await answered(pauses, await sentPause(asked, "others", [y]), y);
      for (const name of ["assigned", "answerer", "earlier", "others"])
        await expectPlanted(world, name);
      const others = await rowsWith(world, "others");

      await erased(world, { tenantId: subject.tenantId, actorId: x });

      expectNone(await rowsWith(world, "assigned"), "the reference of a pause assigned to it");
      expectNone(await rowsWith(world, "answerer"), "the reference of a pause it answered");
      expectNone(await rowsWith(world, "earlier"), "the reference an earlier request left");
      expect(await rowsWith(world, "others"), "another actor's pause keeps its own").toStrictEqual(
        others,
      );
    }),
});

const replacedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a pause that replaced the erased actor's keeps its own external reference and none of the replaced one's, in its trail and notices either",
  run: () =>
    withPauses(target, async (world, asked) => {
      const { pauses, subject, x, y } = asked;
      const { tenantId } = subject;
      const old = await sentPause(asked, "replaced", [x]);
      const pauseId = newPauseId();
      const change = { seen: seenOf(old), pauseId, assignees: [y] };
      await pauses.reassignByTenantIdAndPauseId(tenantId, old.pauseId, change, NINE, LISTENING);
      const own = referenceOf("replacement").text;
      await pauses.markSentByTenantIdAndPauseId(tenantId, pauseId, LISTENING, own);
      await expectPlanted(world, "replaced");

      await erased(world, { tenantId, actorId: x });

      expectNone(await rowsWith(world, "replaced"), "the reference of the replaced pause");
      expect((await foundPause(pauses, tenantId, pauseId)).externalRef).toBe(own);
    }),
});

const openCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an open pause with other assignees keeps its external reference and the report names it; the reference goes when the pause closes",
  run: () =>
    withPauses(target, async (world, asked) => {
      const { pauses, subject, x, y } = asked;
      const { tenantId } = subject;
      const open = await sentPause(asked, "open", [x, y]);
      await movedInPlace(pauses, open, [y, x]);

      const report = await eraseDataIn(world.surface(), { tenantId, actorId: x });

      expect(report.status).toBe("completed");
      expect(report.notices.join(" "), "the report names the open pause").toContain(open.pauseId);
      const left = await foundPause(pauses, tenantId, open.pauseId);
      expect(left.externalRef, "y still answers by it").toBe(referenceOf("open").text);

      const closed = await answered(pauses, left, y);
      expect(closed?.externalRef, "the closed pause as the store returns it").toBeUndefined();
      expectNone(await rowsWith(world, "open"), "the reference after the pause closed");
      // a channel whose send returned late names the closed pause again
      const late = referenceOf("open").text;
      await pauses.markSentByTenantIdAndPauseId(tenantId, open.pauseId, LISTENING, late);
      expectNone(await rowsWith(world, "open"), "the reference of a send that returned late");
    }),
});

const movedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an open pause that was moved in place from the erased actor to another keeps its external reference and the report names it; the reference goes when the pause closes",
  run: () =>
    withPauses(target, async (world, asked) => {
      const { pauses, subject, x, y } = asked;
      const { tenantId } = subject;
      const sent = await sentPause(asked, "handed-on", [x]);
      await movedInPlace(pauses, sent, [y]);
      await sentPause(asked, "never-asked", [y]);

      const { notices } = await eraseDataIn(world.surface(), { tenantId, actorId: x });

      expect(notices.join(" "), "the report names the pause").toContain("handed-on");
      expect(notices.join(" "), "and no other actor's").not.toContain("never-asked");
      const left = await foundPause(pauses, tenantId, sent.pauseId);
      expect(left.externalRef, "y answers by it").toBe(referenceOf("handed-on").text);
      await answered(pauses, left, y);
      expectNone(await rowsWith(world, "handed-on"), "the reference after the pause closed");
    }),
});

const loggedCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "the answer log and the execution history lose the external reference with the actor, and a write that comes later with the raw id or the pseudonym brings none back",
  run: () =>
    withPauses(target, async (world, { subject, x }) => {
      const pseudonym = pseudonymIn(world, subject.tenantId, x);
      await plantLogs(world, x, "logged");
      await plantLogs(world, pseudonym, "earlier");

      await erased(world, { tenantId: subject.tenantId, actorId: x });

      expectNone(await rowsWith(world, "logged"), "the reference in the logs");
      expectNone(await rowsWith(world, "earlier"), "the reference an earlier request left there");
      await plantLogs(world, x, "raw");
      expectNone(await rowsWith(world, "raw"), "written late under the raw id");
      await plantLogs(world, pseudonym, "pseudonym");
      expectNone(await rowsWith(world, "pseudonym"), "written late under the pseudonym");
    }),
});

/** The external reference's cases for `target`. */
export const erasureReferenceCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  closedCase(target),
  replacedCase(target),
  openCase(target),
  movedCase(target),
  loggedCase(target),
];
