import { z } from "zod";
import { readStoredRow } from "../../core/stored-json.js";
import type { SequencedExecutionEvent } from "../execution-stream.repository.js";
import { parsedStoredJson } from "../stored-step.js";

/** The rows of the execution stream's two tables (#1613) as they are read, and an event row as the event it holds. */

export const HeadRow = z.object({
  first_seq: z.number(),
  last_seq: z.number(),
  is_terminal: z.number(),
});
const EventRow = z.object({
  seq: z.number(),
  at: z.string(),
  tenant_id: z.string(),
  root_execution_id: z.string(),
  execution_id: z.string(),
  parent_execution_id: z.string().nullable(),
  workflow: z.string(),
  event: z.string(),
});
/** What a row's event has at least: an object that says what happened. */
const eventRecord = (): z.ZodType => z.looseObject({ kind: z.string() });
export const TreeRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
});

/** A row as the event the store was given, with the sequence the row has. */
export const eventOf = (row: unknown): SequencedExecutionEvent => {
  const stored = readStoredRow({ what: "execution stream event", row, schema: EventRow });
  // the column holds exactly what `appendBatch` wrote, an object that names its kind (checked)
  const event = parsedStoredJson({
    what: "execution stream event",
    text: stored.event,
    schema: eventRecord(),
  }) as SequencedExecutionEvent["event"];
  return {
    sequence: stored.seq,
    at: stored.at,
    tenantId: stored.tenant_id,
    rootExecutionId: stored.root_execution_id,
    executionId: stored.execution_id,
    ...(stored.parent_execution_id === null
      ? {}
      : { parentExecutionId: stored.parent_execution_id }),
    workflow: stored.workflow,
    event,
  };
};
