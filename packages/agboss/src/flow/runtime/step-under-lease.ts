import type { FrameLease } from "../context/frame-lease.js";

/**
 * `work` as a running step of its execution's lease (#471): never yielded under it, taken back first when it was. Refused before it
 * starts once the tree lets no new step start: a pause, a stop, a cancel or a hold (#1859).
 */
export async function underLease<TResult>(
  lease: FrameLease | undefined,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const leave = await lease?.enterStep();
  try {
    return await work();
  } finally {
    leave?.();
  }
}
