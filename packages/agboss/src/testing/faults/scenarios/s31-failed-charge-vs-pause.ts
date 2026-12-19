import { ExecutionStatus } from "../../../app/types.js";
import type { FaultCluster } from "../cluster.js";
import type { PodEventFact } from "../facts.js";
import { FaultStepPoint } from "../fixture/pod-link.js";
import type { FaultPod } from "../pod.js";
import type { RunnableFaultScenario } from "../scenario.js";
import { eventsOf, expectThat, heldStep, holdStep, release } from "./kit.js";
import { answerOn, pausedOrderOn, type PausedOrder } from "./pause-kit.js";

/**
 * Scenario 31 (#1700): a charge that declines meets an `Immediate` pause from another pod. The order
 * rests at its question on pod a, its answer resumes it there and the resumed pass is held at the
 * charge; pod b pauses the thread (`Immediate`: a's token fenced, a not told before its next renewal).
 * a's pass is let go: the charge declines — a real failure — and its error write renews a's lease,
 * whose look finds the pause and aborts the run with it. The failure survives the pause: the order
 * fails, its reservation released once on a lease above the fence, the declined charge never run
 * again. If a renewal told a of the pause before the charge ran, the charge was interrupted, not
 * declined: the tree parks, b's unpause runs it, and it declines then. Whichever way, the charge
 * declines exactly once, the order ends `failed`, nothing is paid, and an unpause after the end
 * runs nothing.
 */

/** The event of the background call `tag` that ended it, as `ok` or as `failed`. */
const answered = (
  cluster: FaultCluster,
  tag: string,
  ok: string,
  failed: string,
): Promise<PodEventFact> =>
  cluster.next(
    `${tag} answered`,
    (event) => event.tag === tag && (event.type === ok || event.type === failed),
  );

/** `op` of the order's thread on `pod`, answered: its end event. */
async function threadCall(
  cluster: FaultCluster,
  pod: FaultPod,
  order: PausedOrder,
  op: "pause" | "unpause",
  tag: string,
): Promise<PodEventFact> {
  await pod.command({ op, tag, threadId: `thread-${order.orderId}` });
  return answered(cluster, tag, op === "pause" ? "paused" : "unpaused", `${op}-failed`);
}

/** The events of `type` at the charge of `orderId`, in order. */
const atCharge = (cluster: FaultCluster, orderId: string, type: string): PodEventFact[] =>
  eventsOf(cluster, type).filter(
    (event) => event.orderId === orderId && event.point === FaultStepPoint.ChargeBefore,
  );

/** The arrivals at the charge of `orderId`, each with the token it ran under. */
const chargeArrivals = (cluster: FaultCluster, orderId: string): PodEventFact[] =>
  atCharge(cluster, orderId, "step");

/** How many times the charge of `orderId` ran on to its decline: arrivals the pause did not stop. */
const declinesOf = (cluster: FaultCluster, orderId: string): number =>
  chargeArrivals(cluster, orderId).length - atCharge(cluster, orderId, "step-stopped").length;

/** What must hold once the tree ended: failed, undone once above the fence, declined once, nothing paid. */
async function expectFailedOnce(
  cluster: FaultCluster,
  order: PausedOrder,
  fenced: number,
): Promise<void> {
  const end = await cluster.ended(order.rootExecutionId);
  expectThat(
    cluster,
    end.type === "failed",
    `${order.orderId} was to end failed, it ended ${end.type}`,
  );
  const released = eventsOf(cluster, "released").filter(
    (event) => event.rootExecutionId === order.rootExecutionId,
  );
  expectThat(
    cluster,
    released.length === 1,
    `the reservation was released ${String(released.length)} times, not once`,
  );
  const undoneAt = Number(released[0]?.token);
  expectThat(
    cluster,
    undoneAt > fenced,
    `the undo ran under token ${String(undoneAt)}, not above the token the pause fenced (${String(fenced)})`,
  );
  const declines = declinesOf(cluster, order.orderId);
  expectThat(cluster, declines === 1, `the charge declined ${String(declines)} times, not once`);
  expectThat(
    cluster,
    cluster.gateway.requests.length === 0,
    `the gateway got ${String(cluster.gateway.requests.length)} requests`,
  );
}

export const s31FailedChargeVsPause: RunnableFaultScenario = {
  id: "s31-failed-charge-vs-pause",
  title:
    "31: a charge that declines meets an Immediate pause from another pod at its error write — the order fails once, undone once above the fence, the declined charge never run again",
  run: async (cluster) => {
    const a = await cluster.pod("a");
    const b = await cluster.pod("b");
    const order = await pausedOrderOn(cluster, a, "o-31", undefined, { decline: true });
    await holdStep(a, FaultStepPoint.ChargeBefore, order.orderId);
    const resumed = await answerOn(a, order.pauseId);
    const held = await heldStep(cluster, a, FaultStepPoint.ChargeBefore, order.orderId);
    // the token the pause fences: the charge's own, at its arrival (the hold's event names none)
    const fenced = Number(chargeArrivals(cluster, order.orderId)[0]?.token);
    const paused = await threadCall(cluster, b, order, "pause", "pause-31");
    expectThat(cluster, paused.type === "paused", `the pause failed: ${JSON.stringify(paused)}`);

    await release(a, held);
    const call = await answered(cluster, resumed, "finished", "resume-failed");
    if (call.type === "finished") {
      // a renewal told a of the pause before the charge ran: interrupted, parked — never declined yet
      expectThat(
        cluster,
        call.status === ExecutionStatus.Paused && declinesOf(cluster, order.orderId) === 0,
        `the resume was to park the interrupted charge: ${JSON.stringify(call)}`,
      );
      const unpaused = await threadCall(cluster, b, order, "unpause", "unpause-31");
      expectThat(
        cluster,
        unpaused.type === "unpaused",
        `the unpause failed: ${JSON.stringify(unpaused)}`,
      );
    } else {
      // the charge declined first: the resume rejects with its failure, never resolves paused
      expectThat(
        cluster,
        String(call.message).includes("declined"),
        `the resume was to reject with the declined charge: ${JSON.stringify(call)}`,
      );
    }
    await expectFailedOnce(cluster, order, fenced);

    // nothing is left to unpause: the declined charge never runs again
    const after = await threadCall(cluster, b, order, "unpause", "unpause-31-after");
    expectThat(
      cluster,
      after.type === "unpause-failed",
      `an unpause of the failed order was to be refused: ${JSON.stringify(after)}`,
    );
    await expectFailedOnce(cluster, order, fenced);
    return b;
  },
};
