import type { PauseRecord } from "./pause-record.js";

/** The pause of a tree at a step key, or `undefined`. */
export const pauseAtStepKey = (
  pauses: readonly PauseRecord[],
  tenantId: string,
  rootExecutionId: string,
  stepKey: string,
): PauseRecord | undefined =>
  pauses.find(
    (pause) =>
      pause.tenantId === tenantId &&
      pause.rootExecutionId === rootExecutionId &&
      pause.stepKey === stepKey,
  );

/** The step keys of the pause's tree. */
export const stepKeysOfTree = (
  pauses: readonly PauseRecord[],
  { tenantId, rootExecutionId }: PauseRecord,
): ReadonlySet<string> =>
  new Set(
    pauses
      .filter((pause) => pause.tenantId === tenantId && pause.rootExecutionId === rootExecutionId)
      .map((pause) => pause.stepKey),
  );
