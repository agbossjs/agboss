import type { Turn, TurnStatus } from "./types.js";

/** A root execution that is not over, as a thread's controls look for it (#1609): what its record says beside its texts. */
export interface OpenRoot extends Pick<
  Turn,
  "id" | "threadId" | "tenantId" | "workflow" | "configVersion"
> {
  /** The run the record names: the root execution's id. */
  readonly runId: string;
  /** It waits in the queue, runs, or rests at a pause. */
  readonly status: Extract<TurnStatus, "queued" | "running" | "paused">;
}

/** The look-up of a thread's controls. */
export interface OpenRootStore {
  /** The thread's records that name a run and are `queued`, `running` or `paused`, oldest first; no text of a record is read. */
  readonly findOpenRootsByThread: (
    tenantId: string,
    threadId: string,
  ) => Promise<readonly OpenRoot[]>;
}
