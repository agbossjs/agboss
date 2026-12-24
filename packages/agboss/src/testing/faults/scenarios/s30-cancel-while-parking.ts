import { ExecutionStatus } from "../../../app/types.js";
import { PauseError } from "../../../core/error-families/pause-errors.js";
import { HoldPhase } from "../../holds/hold-points.js";
import { StoreHoldPoint } from "../../holds/store-points.js";
import type { FaultCluster } from "../cluster.js";
import type { PodEventFact } from "../facts.js";
import { FaultStepPoint, stepPointOf } from "../fixture/pod-link.js";
import type { FaultPod } from "../pod.js";
import type { RunnableFaultScenario } from "../scenario.js";
import { eventsOf, expectThat, heldAt, heldStep, holdStep, holdStore, release } from "./kit.js";
import { answerOn, pausedOrderOn, pauseStateOn, type PausedOrder } from "./pause-kit.js";

/**
 * Scenario 30 (#1694): a cancel that lands while the holder of an `Immediate`-paused tree is parking.
 * The order rests at its question on pod a, its answer resumes it there and the resumed pass is held
 * at the charge; pod b pauses the thread (`Immediate`: a's token fenced, a not told before its next
 * renewal) and then cancels it (the mark and the request key, the root still `running`). a's pass is
 * let go: its charge is refused by the pause's fence and it parks — or a renewal told it first —, and
 * meets the cancel on its way to rest. Whichever way, the undo of the cancelled tree runs on a lease
 * above the pause's fence, never under the fenced token (where every fenced write of it is refused
 * as the pause): the reservation is released once, nothing is charged or paid, the root ends
 * `cancelled`, and the resume's call resolves (paused or cancelled) — never rejects with
 * `ExecutionError.CompensationFailed` ("its tree is being paused"). One rejection is right (#1609): a
 * sweep took the answered tree before the resume had its lease, so the resume comes to a tree that has
 * ended; its answer is refused with `PauseError.Closed`, and only once the root is `cancelled`.
 *
 * Scenario 30b (#1609) forces that order: the resume is stopped after it recorded its answer, the sweep
 * of either pod moves the tree to the charge, the other pod pauses and cancels it, and the resume goes
 * on only after the tree's end.
 */

/** The event of the background call `tag` of `pod` that ended it, as `ok` or as `failed`. */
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

/** Pod b pauses the order's thread (`Immediate`), then cancels it: both answered. */
async function pausedThenCancelled(
  cluster: FaultCluster,
  b: FaultPod,
  order: PausedOrder,
): Promise<void> {
  const threadId = `thread-${order.orderId}`;
  await b.command({ op: "pause", tag: "pause-30", threadId });
  const paused = await answered(cluster, "pause-30", "paused", "pause-failed");
  expectThat(cluster, paused.type === "paused", `the pause failed: ${JSON.stringify(paused)}`);
  await b.command({ op: "cancel", tag: "cancel-30", threadId });
  const cancelled = await answered(cluster, "cancel-30", "cancelled", "cancel-failed");
  expectThat(
    cluster,
    cancelled.type === "cancelled" && cancelled.cancelled === true,
    `the cancel was to answer cancelled: ${JSON.stringify(cancelled)}`,
  );
}

/** What must hold once the tree ended: cancelled, undone once above the fence, nothing charged or paid. */
async function expectUndoneAboveFence(
  cluster: FaultCluster,
  b: FaultPod,
  order: PausedOrder,
): Promise<void> {
  const state = await pauseStateOn(b, order.rootExecutionId);
  expectThat(
    cluster,
    state.rootStatus === "cancelled",
    `${order.orderId} was to end cancelled, it is ${String(state.rootStatus)}`,
  );
  const released = eventsOf(cluster, "released").filter(
    (event) => event.rootExecutionId === order.rootExecutionId,
  );
  expectThat(
    cluster,
    released.length === 1,
    `the reservation was released ${String(released.length)} times, not once`,
  );
  // the fixture's undo writes nothing fenced: what proves it was not run under the fenced token
  // (where any fenced write of it would be refused as the pause) is the token it ran under — above
  // the token of the charge's step the pause fenced
  const charging = eventsOf(cluster, "step").filter(
    (event) => event.orderId === order.orderId && event.point === FaultStepPoint.ChargeBefore,
  );
  const fenced = Number(charging.at(-1)?.token);
  const undoneAt = Number(released[0]?.token);
  expectThat(
    cluster,
    undoneAt > fenced,
    `the undo ran under token ${String(undoneAt)}, not above the token the pause fenced (${String(fenced)})`,
  );
  const charged = eventsOf(cluster, "step").filter(
    (event) => event.orderId === order.orderId && event.point === FaultStepPoint.ChargeAfter,
  );
  expectThat(cluster, charged.length === 0, `the cancelled order was charged`);
  expectThat(
    cluster,
    cluster.gateway.requests.length === 0,
    `the gateway got ${String(cluster.gateway.requests.length)} requests`,
  );
}

/** The late resume's refusal (#1609): the pause closed with the tree's end. */
const isRefusedClosed = (call: PodEventFact): boolean =>
  call.type === "resume-failed" && call.error === PauseError.Closed.name;

/** The resume resolved paused or cancelled, or came to a tree that was `cancelled` already and was refused. */
async function expectResumeAnswered(
  cluster: FaultCluster,
  b: FaultPod,
  order: PausedOrder,
  call: PodEventFact,
): Promise<void> {
  const resolved =
    call.type === "finished" &&
    (call.status === ExecutionStatus.Paused || call.status === ExecutionStatus.Cancelled);
  const isLate =
    isRefusedClosed(call) &&
    (await pauseStateOn(b, order.rootExecutionId)).rootStatus === "cancelled";
  expectThat(
    cluster,
    resolved || isLate,
    `the resume's call was to resolve paused or cancelled, or be refused as closed once the root was cancelled: ${JSON.stringify(call)}`,
  );
}

export const s30CancelWhileParking: RunnableFaultScenario = {
  id: "s30-cancel-while-parking",
  title:
    "30: a cancel on another pod lands while the holder of an Immediate-paused tree parks — undone once on a lease above the fence, nothing charged, the order cancelled",
  run: async (cluster) => {
    const a = await cluster.pod("a");
    const b = await cluster.pod("b");
    const order = await pausedOrderOn(cluster, a, "o-30", undefined, { cancelled: true });
    await holdStep(a, FaultStepPoint.ChargeBefore, order.orderId);
    const resumed = await answerOn(a, order.pauseId);
    const held = await heldStep(cluster, a, FaultStepPoint.ChargeBefore, order.orderId);
    await pausedThenCancelled(cluster, b, order);

    await release(a, held);
    const call = await answered(cluster, resumed, "finished", "resume-failed");
    await expectResumeAnswered(cluster, b, order, call);
    await cluster.ended(order.rootExecutionId);
    await expectUndoneAboveFence(cluster, b, order);
    return b;
  },
};

export const s30bResumeAfterCancelledEnd: RunnableFaultScenario = {
  id: "s30b-resume-after-cancelled-end",
  title:
    "30b: a sweep moves an answered tree before the answer's own resume has its lease, the tree is paused (Immediate) and cancelled — the late resume is refused as closed, undone once above the fence, nothing charged",
  run: async (cluster) => {
    const a = await cluster.pod("a");
    const b = await cluster.pod("b");
    const order = await pausedOrderOn(cluster, a, "o-30b", undefined, { cancelled: true });
    for (const pod of [a, b]) await holdStep(pod, FaultStepPoint.ChargeBefore, order.orderId);
    // a records its answer, and its call stops right after: before the take of the lease
    const { pauseId } = order;
    await holdStore(a, StoreHoldPoint.PauseResolve, pauseId, { phase: HoldPhase.After });
    const resumed = await answerOn(a, pauseId);
    const answer = await heldAt(cluster, a, StoreHoldPoint.PauseResolve, pauseId);
    // the sweep of one of the pods takes the answered tree and runs it to the charge
    const charge = await cluster.next(
      `the charge of ${order.orderId} held on either pod`,
      (event) =>
        event.type === "held" &&
        event.point === stepPointOf(FaultStepPoint.ChargeBefore) &&
        event.key === order.orderId,
    );
    const [holder, other] = charge.pod === a.name ? [a, b] : [b, a];
    await pausedThenCancelled(cluster, other, order);
    await release(holder, charge);
    await cluster.ended(order.rootExecutionId);

    await release(a, answer);
    const call = await answered(cluster, resumed, "finished", "resume-failed");
    expectThat(
      cluster,
      isRefusedClosed(call),
      `the late resume was to be refused as closed: ${JSON.stringify(call)}`,
    );
    await expectUndoneAboveFence(cluster, b, order);
    return b;
  },
};
