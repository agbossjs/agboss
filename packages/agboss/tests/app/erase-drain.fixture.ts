import { eraseDataIn } from "../../src/app/erase-data.js";
import { erasureStatusIn } from "../../src/app/erase-jobs.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import { EraseStatus, type EraseOptions } from "../../src/app/erase-types.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { swept, type ActorBackend } from "./erase-actor.fixture.js";

/** What a test drives: the backend, its clock, an instance's surface over it, a request and a look of the sweep. */
interface ErasureWorld {
  readonly backend: ActorBackend;
  readonly clock: ActorBackend["clock"];
  readonly surfaceOf: (over?: Partial<EraseSurface>) => EraseSurface;
  /** The request as an instance that runs no jobs opens it: only the sweep ever runs it. */
  readonly opened: (options: EraseOptions) => Promise<string>;
  /** One look of the sweep, and what the request's status says after it. */
  readonly look: (jobId: string) => Promise<readonly unknown[]>;
  /** The look that goes past the undo, and what the status says a minute later. */
  readonly past: (jobId: string) => Promise<readonly unknown[]>;
}

/** Live trees whose undo is over once the clock is at `end`, on one clock for the runner and the store's leases. */
export async function erasureWorld(
  make: () => ActorBackend,
  parts: { readonly ids: readonly string[]; readonly end?: Milliseconds } & Partial<
    Pick<ExecutionControl, "cancelExecution">
  >,
): Promise<ErasureWorld> {
  const backend = make();
  const { clock } = backend;
  for (const id of parts.ids)
    await backend.leases.claimExecutionId({
      ...{ executionId: id, tenantId: "default", ownerId: "ann", threadId: `t-${id}` },
    });
  const end = clock.now().getTime() + (parts.end ?? Number.POSITIVE_INFINITY);
  const control: ExecutionControl = {
    cancelExecution:
      parts.cancelExecution ?? (() => Promise.resolve(ExecutionCancelOutcome.Requested)),
    executionStateOf: () =>
      Promise.resolve({
        status:
          clock.now().getTime() < end
            ? DurableExecutionStatus.Running
            : DurableExecutionStatus.Cancelled,
      }),
    claimExecutionId: () => Promise.resolve(true),
  };
  const surfaceOf = (over: Partial<EraseSurface> = {}) =>
    backend.surface({
      control,
      clock: {
        now: () => clock.now(),
        monotonicNow: () => clock.monotonicNow(),
        sleep: async (delay) => {
          await clock.advance(delay);
        },
      },
      stores: {},
      ...over,
    });
  /** The request as an instance that runs no jobs opens it: only the sweep ever runs it. */
  const opened = async (options: EraseOptions): Promise<string> =>
    (await eraseDataIn(surfaceOf({ runsJobs: false }), { ownerId: "ann" }, options)).jobId;
  /** One look of the sweep, and what the request's status says after it. */
  const look = async (jobId: string) => {
    await swept(surfaceOf());
    const report = await erasureStatusIn(surfaceOf(), jobId);
    return [report?.status, report?.unfinishedUndo];
  };
  /** The look that goes past the undo, and what the status says a minute later: a look never waits for the holders itself. */
  const past = async (jobId: string) => {
    const [status] = await look(jobId);
    if (status !== EraseStatus.Running) return [status, "not past the undo"];
    await clock.advance(seconds(60));
    return look(jobId);
  };
  return { backend, clock, surfaceOf, opened, look, past };
}
