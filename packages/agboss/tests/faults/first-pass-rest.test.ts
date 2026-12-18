import { expect, it } from "vitest";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { systemClock, waitOf } from "../../src/infrastructure/clock.js";
import { HoldPhase } from "../../src/testing/faults/hold-points.js";
import { runFaultScenario, type RunnableFaultScenario } from "../../src/testing/faults/scenario.js";
import { a2aCall, a2aPod } from "../../src/testing/faults/scenarios/a2a-kit.js";
import { expectThat, heldAt, holdStore, release } from "../../src/testing/faults/scenarios/kit.js";
import { canceledOnBoth, pausedTask } from "../../src/testing/faults/scenarios/s18-kit.js";
import { StoreHoldPoint } from "../../src/testing/faults/store-points.js";
import { A2ATaskState } from "../../src/infrastructure/a2a-task.repository.js";
import { sqliteFaultTarget } from "./sqlite-target.js";

/**
 * #980 — scenario 18's `pausedTask` hands back a task whose first pass has let go of its lease. A
 * caller reads `INPUT_REQUIRED` while that pass still holds the lease (its rest is announced before
 * its release, #901): a follow-up sent then is taken by the first pass's drain, not by its own
 * resume, so a cancel that stops the drained pass ends the follow-up with `-32004` (18d's end), not
 * the acceptance 18 expects. Under load the window was wide enough to hit once in CI. The first
 * pass's release is held here: `pausedTask` must not return while it is.
 */
const resting: RunnableFaultScenario = {
  id: "s18-rest-before-follow-up",
  title: "pausedTask returns only once the first pass released the lease",
  run: async (cluster) => {
    const a = await a2aPod(cluster, "a");
    await holdStore(a, StoreHoldPoint.LeaseRelease, undefined);
    let isReturned = false;
    const paused = pausedTask(cluster, a, "o-18r").then((taskId) => {
      isReturned = true;
      return taskId;
    });
    const held = await heldAt(cluster, a, StoreHoldPoint.LeaseRelease);
    // the rest is visible to a caller while the release is held: the read that saw it was answered
    await cluster.next(
      "INPUT_REQUIRED told to a caller",
      (event) => event.type === "a2a-answer" && event.state === A2ATaskState.InputRequired,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expectThat(cluster, !isReturned, "pausedTask returned while the first pass held its lease");
    await release(a, held);
    const taskId = await paused;
    await a2aCall(cluster, a, "CancelTask", { id: taskId });
    await canceledOnBoth(cluster, [a], taskId);
    return a;
  },
};

it("#980: a task handed back by pausedTask has no pass holding its lease", async () => {
  await expect(runFaultScenario(resting, sqliteFaultTarget())).resolves.toBeDefined();
}, 120_000);

/**
 * #1688 — `pausedTask` hands back a task whose pause's `opened` notice was delivered. The delivery
 * reads the pause by its id (`pause.find`) on the pod that claimed it — at once, or at a later tick
 * of its look —, the very read 18b holds on a for the follow-up's resume: in CI the hold caught the
 * delivery's read, and the resume ran unheld against the cancel (`b's cancel []`). The delivery is
 * held here after its claim, before that read: `pausedTask` must not return while it is.
 */
const delivered: RunnableFaultScenario = {
  id: "s18-rest-notice-delivered",
  title: "pausedTask returns only once the pause's opened notice was delivered",
  run: async (cluster) => {
    const a = await a2aPod(cluster, "a");
    // the first claim that takes a notice — the opened one, the only one — held after it, before its read
    await holdStore(a, StoreHoldPoint.PauseNoticeClaim, undefined, { phase: HoldPhase.After });
    let isReturned = false;
    const paused = pausedTask(cluster, a, "o-18n").then((taskId) => {
      isReturned = true;
      return taskId;
    });
    const held = await heldAt(cluster, a, StoreHoldPoint.PauseNoticeClaim);
    // a lease of the pods' clock: what pausedTask took to return before #1688, a lease and more
    await Promise.race([
      paused,
      systemClock.sleep(waitOf(EXECUTION_LEASE / cluster.options.timeScale)),
    ]);
    expectThat(cluster, !isReturned, "pausedTask returned while the opened notice was undelivered");
    await release(a, held);
    const taskId = await paused;
    await a2aCall(cluster, a, "CancelTask", { id: taskId });
    await canceledOnBoth(cluster, [a], taskId);
    return a;
  },
};

it("#1688: a task handed back by pausedTask has its opened notice delivered", async () => {
  await expect(runFaultScenario(delivered, sqliteFaultTarget())).resolves.toBeDefined();
}, 120_000);
