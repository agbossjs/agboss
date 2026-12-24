import { expect, it } from "vitest";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { systemClock, waitOf } from "../../src/infrastructure/clock.js";
import { HoldPhase } from "../../src/testing/holds/hold-points.js";
import { runFaultScenario, type RunnableFaultScenario } from "../../src/testing/faults/scenario.js";
import { expectThat, heldAt, holdStore, release } from "../../src/testing/faults/scenarios/kit.js";
import {
  canceledOnBoth,
  isCanceled,
  movedBy,
  raced,
  transitionsOf,
} from "../../src/testing/faults/scenarios/s18-kit.js";
import { cancelOnB } from "../../src/testing/faults/scenarios/s18-leases.js";
import { StoreHoldPoint } from "../../src/testing/holds/store-points.js";
import { sqliteFaultTarget } from "./sqlite-target.js";

/**
 * #1688 — 18b's cancel withdraws the pause on b. b's `CancelTask` marks the tree before it takes the
 * tree's lease to end it, and any pod's sweep ends a resting tree that carries the mark (#1152): in
 * CI a's sweep came in that window, ended the tree and withdrew the pause in b's place (`a's resolve
 * [], b's cancel []`). Here b is held right after its mark is durable for longer than a sweep period,
 * its own sweep's takes held meanwhile, so only a's sweep can look: `cancelOnB` must keep it out.
 *
 * b's own sweep stays held while b's cancel goes on: a take of it let go together with the mark would
 * end the tree itself, and the cancel then answers, rightly, `WORKING` — the end is another mover's.
 */
const fenced: RunnableFaultScenario = {
  id: "s18b-cancel-on-b-fenced",
  title: "cancelOnB: b withdraws the pause though a's sweep looks between b's mark and b's end",
  run: async (cluster) => {
    const race = await raced(cluster, "o-18f", StoreHoldPoint.PauseFind, HoldPhase.Before);
    const { a, b, taskId } = race;
    await holdStore(b, StoreHoldPoint.LeaseRequestCancel, taskId, { phase: HoldPhase.After });
    const takes = String(await holdStore(b, StoreHoldPoint.LeaseAcquire, taskId, { times: 1000 }));
    const cancelling = cancelOnB(cluster, { a, b }, taskId);
    const mark = await heldAt(cluster, b, StoreHoldPoint.LeaseRequestCancel, taskId);
    // a lease and a half of the pods' clock: more than one look of a's sweep
    await systemClock.sleep(waitOf((1.5 * EXECUTION_LEASE) / cluster.options.timeScale));
    // b's sweep looks one tree after another: waiting at a take of this one, it asks no other
    // while b's cancel, whose own take is free from here on, ends the tree
    await heldAt(cluster, b, StoreHoldPoint.LeaseAcquire, taskId);
    await b.command({ op: "disarm", armId: takes });
    await release(b, mark);
    const cancel = await cancelling;
    await b.command({ op: "release-all" });
    expectThat(cluster, isCanceled(cancel), `b's cancel answered ${JSON.stringify(cancel)}`);
    expectThat(
      cluster,
      movedBy(cluster, b, StoreHoldPoint.PauseCancel).includes(true),
      `b's cancel was to withdraw the pause: ${transitionsOf(cluster, a, b)}`,
    );
    await race.resumed();
    await canceledOnBoth(cluster, [a, b], taskId);
    return b;
  },
};

it("#1688: b's cancel of a resting task withdraws its pause on b, a's sweep kept out", async () => {
  await expect(runFaultScenario(fenced, sqliteFaultTarget())).resolves.toBeDefined();
}, 120_000);
