import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import {
  Observer,
  type ExecutionResumeEvent,
  type ValuesOutdatedEvent,
} from "../../../src/index.js";
import { LoopWorkflow } from "../../flow/runtime/fixtures/outdating.workflow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { OwnTreeWorkflow } from "./own-tree-call.workflow.js";
import { Checkout } from "./run-context.workflow.js";

/** #1894: a step of a seat's booking calls the application about another execution: a booking, or a checkout that waits for an approval. */

/** What the hook does at the next outdated value, once: it runs in a node of the graph, outside every step. */
export const nextOutdated: { call: ((threadId: string) => Promise<unknown>) | undefined } = {
  call: undefined,
};

/** What the hook does at the next resume, once: the lease is held, and no node of the graph runs yet. */
export const nextResumed: { call: ((threadId: string) => Promise<unknown>) | undefined } = {
  call: undefined,
};

@Observer()
export class OutdatedCallObserver {
  async onValuesOutdated(event: ValuesOutdatedEvent): Promise<void> {
    const { call } = nextOutdated;
    nextOutdated.call = undefined;
    await call?.(event.threadId);
  }

  async onExecutionResume(event: ExecutionResumeEvent): Promise<void> {
    const { call } = nextResumed;
    nextResumed.call = undefined;
    await call?.(event.threadId);
  }
}

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OwnTreeWorkflow, Checkout, LoopWorkflow],
  observers: [OutdatedCallObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
};

@Application({ name: "another-tree-application", ...COMMON })
export class AnotherTreeApplication {}

@Application({ name: "another-tree-sqlite-application", ...COMMON, storage: sqliteTestStorage() })
export class SqliteAnotherTreeApplication {}
