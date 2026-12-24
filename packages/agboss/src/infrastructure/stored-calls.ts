import { z } from "zod";
import { ActionCallStatus, type ActionCallRecord } from "../flow/runtime/action-calls.js";
import { A2ACallOperation, A2ACallStatus, type A2ACallRecord } from "../flow/runtime/a2a-calls.js";
import { StoredError, StoredStepRecord } from "./stored-record-parts.js";

/**
 * What #1586 added to a kept execution as a store keeps it as JSON: the visits of its actions, its steps' calls to
 * A2A agents and the transcriptions of its files. Every one is optional, so a record 0.1.3 kept — which has none —
 * reads as it did and a replay can tell "not recorded" from "none".
 */

const text = z.string();

/** One visit of an action; `input` is a plain record, `output` any JSON (absent: void or failed). */
export const StoredActionCall: z.ZodType<ActionCallRecord> = z.object({
  step: StoredStepRecord,
  input: z.record(text, z.unknown()),
  output: z.unknown().optional(),
  variant: text.optional(),
  status: z.enum(ActionCallStatus),
  error: StoredError.optional(),
  startedAt: text,
  endedAt: text,
});

/** One call to an A2A agent (#1586); one that untyped code gave no input has none in its JSON (#1923): it is read as `undefined`. */
export const StoredA2ACall: z.ZodType<A2ACallRecord> = z
  .object({
    step: StoredStepRecord,
    agent: text,
    operation: z.enum(A2ACallOperation),
    taskId: text.optional(),
    key: text.optional(),
    contextId: text.optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    status: z.enum(A2ACallStatus),
    error: StoredError.optional(),
    startedAt: text,
    endedAt: text,
  })
  .transform((stored): A2ACallRecord => ({ ...stored, input: stored.input }));

/** The transcriptions of files by cache key (#1586). */
export const StoredFileTranscripts = z.record(text, text);

/** The fields a record and a child share for them. */
export const storedCallsShape = {
  actionCalls: z.array(StoredActionCall).optional(),
  a2aCalls: z.array(StoredA2ACall).optional(),
  fileTranscripts: StoredFileTranscripts.optional(),
};
