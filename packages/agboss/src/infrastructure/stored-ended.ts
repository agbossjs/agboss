import { StoredRagCall } from "./stored-rag-call.js";
import { z } from "zod";
import { ChildExecutionStatus, type EndedChildRecord } from "../flow/runtime/child-records.js";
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

/** What a child that ended keeps but its children (#263). */
export const storedEndedShape = {
  executionId: text,
  parentExecutionId: text,
  rootExecutionId: text,
  workflow: StoredWorkflow,
  itemIndex: count.optional(),
  depth: count,
  launchedBy: z.object({ nodeId: text, visitNumber: count }),
  start: StoredComponent,
  input: z.unknown(),
  status: z.enum(ChildExecutionStatus),
  finish: StoredComponent.optional(),
  output: z.unknown().optional(),
  error: StoredError.optional(),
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

/** A child execution that ended, as its parent's state keeps it (#263): its own children nested. */
export const StoredEndedChild: z.ZodType<EndedChildRecord> = z.lazy(() =>
  z.object({ ...storedEndedShape, children: z.array(StoredEndedChild) }),
);
