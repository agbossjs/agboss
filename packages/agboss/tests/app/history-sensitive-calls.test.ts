/**
 * #1586 — a root's history record keeps its actions' and A2A calls' data masked exactly as a child's ended record
 * does: the `sensitive` fields of its DTOs never reach the store (one helper, `maskedOwnRecords`, for both).
 */
import { describe, expect, it, vi } from "vitest";
import { Text } from "../../src/dto/index.js";
import { PiiAction } from "../../src/index.js";
import {
  keepExecutionRecord,
  EMPTY_STATE,
  historyRestOf,
} from "../../src/app/execution-history.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { childRecordOf } from "../../src/flow/runtime/child-exit.js";
import { ChildExecutionStatus } from "../../src/flow/runtime/child-records.js";
import { keptValuesOf } from "../../src/app/checkpoint-readable.js";

vi.mock("../../src/app/checkpoint-readable.js", () => ({ keptValuesOf: vi.fn() }));
vi.mock("../../src/app/history-masked.js", () => ({
  maskedRecordOf: vi.fn((_d: unknown, _k: unknown, record: unknown) => Promise.resolve(record)),
}));
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: vi.fn(() => ({ workflow: { name: "w", version: "1" } })),
}));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  nodeRecordIn: vi.fn((_deps: unknown, id: string) => ({ node: id })),
  recordOfNode: vi.fn((_records: unknown, id: string) => ({ node: id })),
}));

class MessageDto {
  @Text({ prompt: "the text" })
  text!: string;

  @Text({ prompt: "the author", sensitive: PiiAction.mask() })
  author!: string;
}
const SECRET = "zoe-7-secret";
const message = { text: "hi", author: SECRET };
const graph = { nodes: new Map(), dtos: new Map([["MessageDto", MessageDto]]) };

const calls = {
  scope: { v: { valueId: "v", slot: "MessageDto", value: message } },
  outdatedValues: [{ valueId: "o", slot: "MessageDto", value: message }],
  actionCalls: [
    { input: { message }, output: message, status: "succeeded" },
    { input: { message }, status: "failed" },
  ],
  a2aCalls: [
    { input: message, output: { text: "answer", author: SECRET }, status: "succeeded" },
    { input: { taskId: "t" }, status: "failed" },
  ],
};

async function rootRecord(): Promise<Record<string, unknown>> {
  const save = vi.fn().mockResolvedValue(undefined);
  vi.mocked(keptValuesOf).mockResolvedValue({
    values: { ...EMPTY_STATE, ...calls, start: "start" },
    flag: {},
  } as never);
  const deps = {
    graph,
    pii: undefined,
    // no agent and no router: the record's digests of the nodes (#1621) read both
    config: { name: "w", version: "1", agents: {} },
    routers: [],
    log: { warn: vi.fn() },
    executionHistory: {
      repository: { save },
      clock: { now: () => new Date("2026-12-18T00:00:00Z") },
      application: { name: "a", version: "1", instanceId: "i" },
    },
  } as never;
  const state = { runId: "r", threadId: "t", tenantId: "x" } as never;
  await keepExecutionRecord(deps, state, historyRestOf(ExecutionStatus.Finished));
  return (save.mock.calls[0] as [Record<string, unknown>])[0];
}

function childRecord(): Record<string, unknown> {
  const child = {
    identity: { executionId: "c", parentExecutionId: "r", rootExecutionId: "r", inheritedUsage: 0 },
    depth: 1,
    workflow: { name: "w" },
    launchedBy: { kind: "x" },
    start: "start",
    input: {},
    records: { graph },
  } as never;
  const state = {
    ...EMPTY_STATE,
    ...calls,
    toolCalls: [],
    retrievals: [],
    stepRecords: [],
    children: [],
  } as never;
  return {
    ...childRecordOf(child, state, {
      status: ChildExecutionStatus.Failed,
      usage: [],
    }),
  };
}

const PARTS = ["scope", "outdatedValues", "actionCalls", "a2aCalls"] as const;

describe("#1586: what a root's history record keeps of its own calls", () => {
  it("holds no sensitive field of an action's or an A2A call's input or output, nor of its scope", async () => {
    const root = await rootRecord();

    expect(JSON.stringify(root)).not.toContain(SECRET);
    expect(root.actionCalls).toMatchObject([
      {
        input: { message: { text: "hi", author: "<author>" } },
        output: { text: "hi", author: "<author>" },
      },
      { input: { message: { text: "hi", author: "<author>" } } },
    ]);
    // a call that gave no output has none after the mask either
    expect((root.actionCalls as object[])[1]).not.toHaveProperty("output");
    expect(root.a2aCalls).toMatchObject([
      { input: { text: "hi", author: "<author>" }, output: { text: "answer", author: "<author>" } },
      { input: { taskId: "t" }, status: "failed" },
    ]);
  });

  it("is masked exactly as the same data in a child's ended record is", async () => {
    const root = await rootRecord();
    const child = childRecord();

    for (const part of PARTS) expect(root[part]).toEqual(child[part]);
  });
});
