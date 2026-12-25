import type { Class } from "../components/injection.js";
import { assertBusinessKey } from "../infrastructure/fenced-effect-key.js";
import { fingerprintsUnder } from "../infrastructure/fenced-effect-fingerprint.js";
import { secretKeyMissing } from "../infrastructure/idempotency-errors.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { enqueuedAs } from "./enqueue.js";
import type { AppDeps } from "./app-deps.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { OpenedRoot } from "./enqueue-row.js";
import type { EnqueuedExecution, EnqueueOptions } from "./enqueue-types.js";
import { manualSlotKeyOf } from "./manual-slot-key.js";

/** A run an operator starts beside a schedule's slots (#1615). */
export interface TriggerRequest {
  readonly application: string;
  readonly schedule: string;
  readonly start: Class;
  readonly input: unknown;
  /** The schedule's `tenant`, as declared. */
  readonly tenant: unknown;
  readonly idempotencyKey?: string | undefined;
}

const EFFECT = "app.triggerScheduleNow";

/** The operator's key, refused before anything is made for it, the input of the run too. */
export function assertedTriggerKey(
  { fingerprintKeys }: Pick<AppDeps, "fingerprintKeys">,
  idempotencyKey: string | undefined,
): void {
  if (idempotencyKey === undefined) return;
  assertBusinessKey({ name: EFFECT, businessKey: idempotencyKey });
  if (fingerprintKeys === undefined) throw secretKeyMissing({ effect: EFFECT });
}

/**
 * What a key is for: a run of this schedule, on the workflow and the start it has. A build that starts another one with it is
 * refused the key: the first run is of its own workflow, whose worker writes what the first call did not, and this build would
 * write it under the wrong one. Not the run's input, as `app.enqueue` has it: that one names the instant it was asked at, so a
 * repeated call never has the same.
 */
function fingerprintsOf(
  { deps }: EnqueueParts,
  { application, schedule, idempotencyKey }: TriggerRequest,
  { workflow, start }: OpenedRoot["row"],
): Partial<QueuedRootExecution> {
  if (idempotencyKey === undefined || deps.fingerprintKeys === undefined) return {};
  const what = { effect: EFFECT, application, schedule, workflow, start };
  const { fingerprint, previousFingerprint } = fingerprintsUnder(deps.fingerprintKeys, what);
  return { fingerprint, previousFingerprint };
}

/** Queued as `app.enqueue` queues a root, under its key when it has one; the first run of a key is answered to every later call. */
export async function triggeredRoot(
  parts: EnqueueParts,
  request: TriggerRequest,
): Promise<EnqueuedExecution> {
  const { application, schedule, start, input, tenant, idempotencyKey } = request;
  const call = {
    ...(tenant === undefined ? {} : { tenant }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  } as EnqueueOptions;
  return enqueuedAs(parts, {
    ...{ start, input, call, effect: EFFECT },
    named: (root) => {
      const id = root.row.idempotencyKeyDigest ?? root.executionId;
      const scheduleSlotKey = manualSlotKeyOf(application, schedule, id);
      return {
        ...root,
        row: { ...root.row, ...fingerprintsOf(parts, request, root.row), scheduleSlotKey },
      };
    },
  });
}
