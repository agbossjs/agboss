import type { FaultCluster } from "../cluster.js";
import type { FaultPod } from "../pod.js";
import { StoreHoldPoint } from "../../holds/store-points.js";
import { a2aCall, type A2AAnswer } from "./a2a-kit.js";
import { eventsOf, holdStore, release } from "./kit.js";

/** Scenario 18's holds of a tree's lease takes (#811 AC4, #1688): who may take the tree, and when. */

/** Holds every `lease.acquire` of `key` on `pods`; the returned function disarms and releases only those holds. */
export async function holdAcquires(
  cluster: FaultCluster,
  pods: readonly FaultPod[],
  key: string,
): Promise<() => Promise<void>> {
  const arms = await Promise.all(
    pods.map(async (pod) => ({
      pod,
      armId: String(await holdStore(pod, StoreHoldPoint.LeaseAcquire, key, { times: 1000 })),
    })),
  );
  return async () => {
    for (const { pod, armId } of arms) {
      await pod.command({ op: "disarm", armId });
      for (const held of eventsOf(cluster, "held", pod).filter((event) => event.armId === armId))
        await release(pod, held);
    }
  };
}

/**
 * b's `CancelTask` of the task, a taking no lease of its tree until it answered (#1688). The cancel
 * marks the tree before it takes the tree's lease to end it, and any pod's sweep ends a resting tree
 * that carries the mark (#1152): a's sweep in that window would withdraw the pause in b's place.
 * A resume held before its mark (18b's) asks for no lease before then.
 */
export async function cancelOnB(
  cluster: FaultCluster,
  pods: { readonly a: FaultPod; readonly b: FaultPod },
  taskId: string,
): Promise<A2AAnswer> {
  const releaseSweep = await holdAcquires(cluster, [pods.a], taskId);
  try {
    return await a2aCall(cluster, pods.b, "CancelTask", { id: taskId });
  } finally {
    await releaseSweep();
  }
}
