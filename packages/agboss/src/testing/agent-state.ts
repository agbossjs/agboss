import {
  DEFAULT_CONTEXT_VALUES,
  DEFAULT_TENANT,
  executionFieldsOf,
  tenantFieldsOf,
  type TenantValues,
} from "../flow/context/context-values.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { finishLine, startLine, type HistoryTurn } from "../flow/runtime/history.js";
import { valueIdOf, type ScopeRecords } from "../flow/runtime/records.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { TestSetupError } from "./errors.js";
import type { AgentCallOptions, AgentHistoryTurn, AgentInput } from "./agent-types.js";

/** The state an agent's visit starts from, and what is read of its result (#995). */

export const isMessage = (input: AgentInput): input is string => typeof input === "string";

/** The fields of a node's input, by name and slot. */
interface InputNode {
  readonly fields: readonly { readonly name: string; readonly slot: string }[];
}

/** The scope an input of declared fields is read from: one record per field, produced by the test. */
export function scopeOf(
  node: InputNode,
  input: Readonly<Record<string, unknown>>,
  agent: string,
): ScopeRecords {
  const names = node.fields.map((field) => field.name);
  const unknown = Object.keys(input).filter((key) => !names.includes(key));
  if (unknown.length > 0) {
    throw new TestSetupError({
      message: `${agent}: input has ${unknown.join(", ")}, which is not a field of its input (${names.join(", ")})`,
    });
  }
  const records = node.fields.flatMap((field) =>
    field.name in input
      ? [
          {
            valueId: valueIdOf("test-input", 1, field.slot),
            slot: field.slot,
            producer: "test-input",
            value: input[field.name],
            builtFrom: [] as readonly string[],
          },
        ]
      : [],
  );
  return Object.fromEntries(records.map((record) => [record.slot, record]));
}

const historyOf = (turns: readonly AgentHistoryTurn[]): HistoryTurn[] =>
  turns.map((turn) => ({
    start: startLine("agent-test-workflow-start", { text: turn.input }),
    finish: finishLine("agent-test-workflow-finish", { text: turn.reply }),
  }));

/** The call's tenant and execution values, validated as `app.execute` validates them. */
export function contextValuesOf(
  contexts: Pick<RuntimeContexts, "tenantContext" | "executionContext">,
  tenant: TenantValues | undefined,
  options: Pick<AgentCallOptions, "execution">,
): ExecutionStateType["contexts"] {
  return {
    ...DEFAULT_CONTEXT_VALUES,
    tenant: tenant === undefined ? DEFAULT_TENANT : tenantFieldsOf(contexts.tenantContext, tenant),
    execution: executionFieldsOf(contexts.executionContext, options.execution),
  };
}

/** The id of the one run a test agent's visit is. */
export const TEST_RUN = "agent-test-run";

/** The state an agent's visit starts from: nothing ran before, the contexts and the memory of the call. */
export function stateOf(
  agent: string,
  contexts: ExecutionStateType["contexts"],
  scope: ScopeRecords,
  history: readonly AgentHistoryTurn[],
): ExecutionStateType {
  return {
    runId: TEST_RUN,
    start: "",
    startInput: {},
    forkEntry: "",
    startedAt: "",
    startedVersion: "",
    contexts,
    scope,
    outdatedValues: [],
    path: [],
    visits: {},
    steps: 0,
    lastError: null,
    next: "",
    finish: "",
    output: undefined,
    budgetUsd: Number.POSITIVE_INFINITY,
    usage: [],
    budgets: [],
    history: historyOf(history),
    memory: history.length === 0 ? {} : { [agent]: { turns: history.length, summaries: [] } },
    approvals: [],
    toolCalls: [],
    retrievals: [],
    actionCalls: [],
    a2aCalls: [],
    stepRecords: [],
    lastPassTraceparent: "",
    launch: null,
    branchRecords: [],
    launches: [],
    piiTokens: {},
    piiKey: null,
    fileTranscripts: {},
    child: null,
    children: [],
    handledErrors: [],
    sidePath: null,
    compensations: [],
    unsettledCalls: [],
  };
}

/** The reply of a text agent is its text; of any other, its answer's JSON. */
export const replyOf = (value: unknown, isText: boolean): string =>
  isText &&
  typeof value === "object" &&
  value !== null &&
  "text" in value &&
  typeof value.text === "string"
    ? value.text
    : JSON.stringify(value);
