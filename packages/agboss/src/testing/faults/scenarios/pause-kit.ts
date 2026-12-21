import { ExecutionStatus } from "../../../app/types.js";
import { PauseStatus } from "../../../infrastructure/pause-record.js";
import type { FaultCluster } from "../cluster.js";
import { OperationPhase } from "../../holds/operation-history.js";
import type { PodEventFact } from "../facts.js";
import type { FaultPod } from "../pod.js";
import { FaultWorkflow, type FaultOrder } from "../pod-protocol.js";
import { FaultPauseStateSchema, type FaultPauseState } from "../pod-pause-state.js";
import { StoreHoldPoint } from "../../holds/store-points.js";
import { expectThat } from "./kit.js";

/**
 * What the pause scenarios (#959) are written with: an order started on a pod that rests at its
 * question, the pause's id read from the rest, and `app.resume` of that id on a pod, in the
 * background. Self-contained — the pause hold points of #939 build on these.
 */

/** An order resting at its pause: its root tree and the pause to answer. */
export interface PausedOrder {
  readonly orderId: string;
  readonly rootExecutionId: string;
  readonly pauseId: string;
}

/** The mailbox of the fixture's listener for a pause, as a hold point keys it. */
export const noticeMailboxOf = (pauseId: string): string =>
  `listener:fault-pause-listener:${pauseId}`;

/** Starts a paused order on `pod` and resolves once its tree rests at its pause. */
export async function pausedOrderOn(
  cluster: FaultCluster,
  pod: FaultPod,
  orderId: string,
  workflow: FaultWorkflow = FaultWorkflow.Pause,
  order: Omit<FaultOrder, "orderId"> = {},
): Promise<PausedOrder> {
  const tag = await cluster.start(pod, workflow, [{ ...order, orderId }]);
  const reserved = await cluster.stepOf(orderId, "reserve");
  const rested = await cluster.next(
    `${orderId} resting at its pause`,
    (event) => event.type === "finished" && event.tag === tag,
  );
  const pauseIds = Array.isArray(rested.pauseIds) ? rested.pauseIds.map(String) : [];
  expectThat(
    cluster,
    rested.status === ExecutionStatus.Paused && pauseIds.length === 1,
    `${orderId} was to rest at one pause, it came to ${JSON.stringify({ status: rested.status, pauseIds })}`,
  );
  return {
    orderId,
    rootExecutionId: String(reserved.rootExecutionId),
    pauseId: pauseIds[0] ?? "",
  };
}

/** `app.resume` of `pauseId` on `pod`, in the background: its tag, and its end as an event. */
export async function answerOn(pod: FaultPod, pauseId: string): Promise<string> {
  const tag = `${pod.name}:resume:${pauseId}`;
  await pod.command({ op: "resume", tag, pauseId });
  return tag;
}

/** The end of the resume `tag`: it finished the tree, on whichever pod. */
export async function resumeFinished(cluster: FaultCluster, tag: string): Promise<PodEventFact> {
  return cluster.next(
    `the resume ${tag} finished`,
    (event) => event.type === "finished" && event.tag === tag,
  );
}

/** The tree's pauses, paused run and answer log, read on `pod` (#939). */
export async function pauseStateOn(
  pod: FaultPod,
  rootExecutionId: string,
): Promise<FaultPauseState> {
  return FaultPauseStateSchema.parse(await pod.command({ op: "pause-state", rootExecutionId }));
}

/**
 * Samples the tree on `pod` now (#941): its root's status beside its pauses', kept for the
 * invariant `no-paused-root-with-closed-pause`; what it read is returned.
 */
export async function sampledTree(
  cluster: FaultCluster,
  pod: FaultPod,
  rootExecutionId: string,
  note: string,
): Promise<FaultPauseState> {
  const state = await pauseStateOn(pod, rootExecutionId);
  cluster.samples.push({
    rootExecutionId,
    rootStatus: state.rootStatus,
    pauseStatuses: state.pauses.map((pause) => pause.status),
    note,
  });
  return state;
}

/** A pending pause's status, as the pause state names it (text). */
const PENDING: string = PauseStatus.Pending;

/**
 * Until the `opened` notice of the one pause the tree rests at was delivered and acknowledged, its
 * listener's mailbox empty (#1688). The delivery reads the pause by its id (`pause.find`) on the pod
 * that claimed it, at once or at a later tick of its look: a hold of a pod's read of the pause
 * (18b's) armed before that would catch it, not the follow-up's. Nothing else reads a resting pause
 * by its id: from here on only an answer does, until a transition writes a new notice.
 */
export async function openedNoticeDelivered(
  cluster: FaultCluster,
  pod: FaultPod,
  rootExecutionId: string,
): Promise<void> {
  const { pauses } = await pauseStateOn(pod, rootExecutionId);
  const waiting = pauses.filter((pause) => pause.status === PENDING);
  expectThat(
    cluster,
    waiting.length === 1,
    `${rootExecutionId} was to rest at one pending pause: ${JSON.stringify(pauses)}`,
  );
  const mailbox = noticeMailboxOf(waiting[0]?.pauseId ?? "");
  await cluster.until(`the opened notice of ${mailbox} acknowledged`, () =>
    cluster.history.events.some(
      (event) =>
        event.phase === OperationPhase.Complete &&
        event.operation === StoreHoldPoint.PauseNoticeAck &&
        event.key === mailbox &&
        (event.output as { isMore?: unknown } | undefined)?.isMore === false,
    ),
  );
}
