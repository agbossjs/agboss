import { StoredRagCall } from "./stored-rag-call.js";
import { z } from "zod";
import {
  ChildExecutionStatus,
  type ChildExecutionRecord,
  type EndedChildRecord,
} from "../flow/runtime/child-records.js";
import {
  StoredCostReport,
  StoredError,
  StoredExecutionStep,
  StoredOutdatedValue,
  StoredScopeValue,
  StoredToolCall,
  StoredWorkflow,
} from "./stored-record-parts.js";
import { storedCallsShape } from "./stored-calls.js";

export { storedCallsShape };
import { StoredComponent } from "./stored-step.js";

const text = z.string();
const count = z.number();

/** What a child that ended keeps but its status fields and children (#263). */
const storedEndedBaseShape = {
  executionId: text,
  parentExecutionId: text,
  rootExecutionId: text,
  workflow: StoredWorkflow,
  itemIndex: count.optional(),
  depth: count,
  launchedBy: z.object({ nodeId: text, visitNumber: count }),
  start: StoredComponent,
  input: z.unknown(),
  path: z.array(text),
  spend: StoredCostReport,
  toolCalls: z.array(StoredToolCall),
  retrievals: z.array(StoredRagCall).default([]),
  /** Added with #1586: absent in a record 0.1.3 kept, which a replay reads as "not recorded". */
  scope: z.array(StoredScopeValue).optional(),
  outdatedValues: z.array(StoredOutdatedValue).optional(),
  ...storedCallsShape,
  steps: z.array(StoredExecutionStep),
};

/** Discriminated Zod schema for an ended child execution (#1341), with optional extra fields (`pauses`). */
const endedUnionOf = <TChild extends z.ZodType, TExtra extends z.ZodRawShape>(
  children: z.ZodArray<TChild>,
  extra: TExtra,
) => {
  const base = { ...storedEndedBaseShape, ...extra, children };
  return z.discriminatedUnion("status", [
    z.object({
      ...base,
      status: z.literal(ChildExecutionStatus.Finished),
      finish: StoredComponent,
      // read with none, as 0.1.3 read it (#1609)
      output: z.unknown().default(undefined),
    }),
    z.object({
      ...base,
      status: z.literal(ChildExecutionStatus.Failed),
      error: StoredError,
    }),
    z.object({
      ...base,
      status: z.literal(ChildExecutionStatus.Stopped),
      reason: text.optional(),
      error: StoredError.optional(),
    }),
    z.object({
      ...base,
      status: z.literal(ChildExecutionStatus.Cancelled),
      reason: text.optional(),
      error: StoredError.optional(),
    }),
  ]);
};

/** A child execution that ended, as its parent's state keeps it (#263): its own children nested. */
export const StoredEndedChild: z.ZodType<EndedChildRecord> = z.lazy(() =>
  endedUnionOf(z.array(StoredEndedChild), {}),
);

/** A child execution that ended, as a history record keeps it: with its pauses (#267 S124 c). */
export const storedChildWithPauses = <TPause extends z.ZodType>(
  pauses: z.ZodArray<TPause>,
  children: z.ZodArray<z.ZodType<ChildExecutionRecord<z.infer<TPause>>>>,
): z.ZodType<ChildExecutionRecord<z.infer<TPause>>> => endedUnionOf(children, { pauses });
