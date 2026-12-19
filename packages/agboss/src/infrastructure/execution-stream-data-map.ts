import type { DataMap } from "./data-map.js";
import {
  Payload,
  None,
  Delete,
  Tenant,
  Owner,
  Thread,
  Root,
  collection,
} from "./data-map-builders.js";

/**
 * The execution streams (`ExecutionStreamRepository`, #1613): a head per tree and its ring buffer of events. The event is
 * masked before it is kept (#1150) and carries no actor, so there is nothing to pseudonymise: an erasure deletes the rows.
 */
export const EXECUTION_STREAM_DATA_MAP: DataMap = {
  collections: {
    execution_stream_heads: collection(
      Delete,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Thread]: "thread_id",
        [Owner]: "owner_id",
      },
      {
        [None]:
          "tenant_id, root_execution_id, thread_id, owner_id, first_seq, last_seq, is_terminal, updated_at, expires_at",
      },
    ),
    execution_stream_events: collection(
      Delete,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Thread]: "thread_id",
        [Owner]: "owner_id",
      },
      {
        [Payload]: "event",
        [None]:
          "tenant_id, root_execution_id, thread_id, owner_id, seq, execution_id, parent_execution_id, workflow, at",
      },
    ),
  },
};

/** The child executions' queue (`ChildExecutionQueueRepository`). */
export const CHILD_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    child_execution_queue: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [Payload]: "run, failure",
        [None]:
          "tenant_id, execution_id, root_execution_id, parent_execution_id, root_workflow, workflow, depth, status, queued_at, instance_id, claimed_at, ended_at, placement, exclude_instance_id, build_id, snapshot_hash, build_sequence, entry_key",
      },
    ),
  },
};
