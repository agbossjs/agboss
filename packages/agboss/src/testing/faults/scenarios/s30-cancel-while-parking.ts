import { ExecutionStatus } from "../../../app/types.js";
import type { FaultCluster } from "../cluster.js";
import type { PodEventFact } from "../facts.js";
import { FaultStepPoint } from "../fixture/pod-link.js";
import type { FaultPod } from "../pod.js";
import type { RunnableFaultScenario } from "../scenario.js";
import { eventsOf, expectThat, heldStep, holdStep, release } from "./kit.js";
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
 * `ExecutionError.CompensationFailed` ("its tree is being paused").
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
    expectThat(
      cluster,
      call.type === "finished" &&
        (call.status === ExecutionStatus.Paused || call.status === ExecutionStatus.Cancelled),
      `the resume's call was to resolve paused or cancelled, never reject: ${JSON.stringify(call)}`,
    );
    await cluster.ended(order.rootExecutionId);
    await expectUndoneAboveFence(cluster, b, order);
    return b;
  },
};
