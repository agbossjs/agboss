import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import {
  callTool,
  callTools,
  failWith,
  ModelFailure,
  replyWith,
  testWith,
} from "../../src/testing/index.js";
import type { ScriptedTurn } from "../../src/testing/turns.js";
import { execute } from "../helpers/flow.js";
import {
  SpendAgent,
  SpendApplication,
  SpendLaunchStart,
  SpendParentStart,
  SpendSideStart,
  SpendStart,
  UNREADABLE,
} from "./failed-step-spend.fixture.js";
import { FETCHABLE, FetchTool, inline, PDF_BYTES, PNG_BYTES } from "./reader.factory.js";

/**
 * #899: a step that fails after it spent — an answer a guardrail blocked, a model that is down — and one that goes on without a
 * file of a tool's result: over the limit, or one the transcriber is down for, beside a call that went well. Every record of it
 * holds the spend the ledger holds, once: the step's, its child's, its branch's, its execution's, its turn's.
 */

const DOC = { document: inline(PNG_BYTES, "image/png", "a.png") };
const test = testWith(SpendApplication);
const fetchOf = (name: string) => callTool(FetchTool, { name });

interface Way {
  readonly turns: () => readonly ScriptedTurn[];
  /** The calls of the ledger: the model's and the transcriber's. */
  readonly calls: number;
  readonly toolCalls: number;
}

const WAYS: Readonly<Record<string, Way>> = {
  "an answer the output guardrail blocks": {
    turns: () => [fetchOf("one"), replyWith("secret")],
    calls: 4,
    toolCalls: 1,
  },
  "a model that is down": {
    turns: () => [fetchOf("one"), failWith(ModelFailure.ServerError)],
    calls: 3,
    toolCalls: 1,
  },
};

/** The files of a tool's result that cannot be shown: the answer is withheld and the step goes on (#1763). */
const WITHHELD: Readonly<Record<string, Way>> = {
  "a tool's file over the limit": {
    turns: () => [fetchOf("one"), fetchOf("two"), replyWith("done")],
    calls: 5,
    toolCalls: 2,
  },
  "a tool's file the transcriber fails on, beside a call that went well": {
    turns: () => [callTools(fetchOf("one"), fetchOf("bad")), replyWith("done")],
    calls: 4,
    toolCalls: 2,
  },
};

/** What the history and the ledger kept, watched for the test. */
const kept = () => {
  const saved = vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");
  const written = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  return {
    record: () => {
      const record = saved.mock.calls.at(-1)?.[0];
      if (record === undefined) throw new Error("no history was kept");
      return record;
    },
    ledgerUsd: () =>
      written.mock.calls.flatMap(([, entries]) => entries).reduce((sum, e) => sum + e.costUsd, 0),
  };
};

const agentStepOf = <S extends { readonly step: { readonly nodeId: string } }>(
  steps: readonly S[],
): S[] => steps.filter(({ step }) => step.nodeId === "spend-agent");

beforeEach(() => {
  FETCHABLE.set("one", inline(PDF_BYTES, "application/pdf", "one.pdf"));
  FETCHABLE.set("two", inline(Buffer.from("%PDF-1.7 two"), "application/pdf", "two.pdf"));
  FETCHABLE.set("bad", inline(UNREADABLE, "application/pdf", "bad.pdf"));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("#899: a step that fails after it spent", () => {
  describe.each(Object.entries(WAYS))("%s", (_way, { turns, calls, toolCalls }) => {
    const spend = { totalUsd: 2, calls };

    test("fails the execution: its history and its turn hold the spend", async ({
      app,
      mockModel,
    }) => {
      const stores = kept();
      mockModel(SpendAgent).thenReturn(...turns());

      await expect(execute(app, SpendStart, DOC)).rejects.toBeInstanceOf(Error);

      const record = stores.record();
      expect(stores.ledgerUsd()).toBe(2);
      expect(record.spend).toMatchObject(spend);
      expect(record.toolCalls).toHaveLength(toolCalls);
      expect(agentStepOf(record.steps)).toEqual([
        expect.objectContaining({ spend: expect.objectContaining(spend) as unknown }),
      ]);
      const turn = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", record.executionId);
      expect(turn?.costUsd).toBe(2);
    });

    test("is taken by a side path: the result and the step hold it", async ({ app, mockModel }) => {
      const stores = kept();
      mockModel(SpendAgent).thenReturn(...turns());

      const result = await execute(app, SpendSideStart, DOC, { includeRecord: true });

      expect(stores.ledgerUsd()).toBe(2);
      expect(result.spend).toMatchObject(spend);
      expect(result.record?.toolCalls).toHaveLength(toolCalls);
      expect(agentStepOf(result.record?.steps ?? [])).toEqual([
        expect.objectContaining({ spend: expect.objectContaining(spend) as unknown }),
      ]);
      expect(stores.record().spend).toMatchObject(spend);
    });

    test("fails a child its parent handles: the child's record holds it", async ({
      app,
      mockModel,
    }) => {
      const stores = kept();
      mockModel(SpendAgent).thenReturn(...turns());

      const result = await execute(app, SpendParentStart, DOC);

      expect(stores.ledgerUsd()).toBe(2);
      expect(result.spend).toMatchObject(spend);
      const [child] = result.children;
      expect(child?.spend).toMatchObject(spend);
      expect(child?.toolCalls).toHaveLength(toolCalls);
      expect(agentStepOf(child?.steps ?? [])).toEqual([
        expect.objectContaining({ spend: expect.objectContaining(spend) as unknown }),
      ]);
    });

    test("fails a branch and its launch: counted once", async ({ app, mockModel }) => {
      const stores = kept();
      mockModel(SpendAgent).thenReturn(...turns());

      await expect(execute(app, SpendLaunchStart, DOC)).rejects.toBeInstanceOf(Error);

      const record = stores.record();
      expect(stores.ledgerUsd()).toBe(2);
      expect(record.spend).toMatchObject(spend);
      expect(record.toolCalls).toHaveLength(toolCalls);
      expect(agentStepOf(record.steps)).toHaveLength(1);
      const turn = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", record.executionId);
      expect(turn?.costUsd).toBe(2);
    });
  });
});

describe("#899, #1763: a step that goes on without a tool's file", () => {
  describe.each(Object.entries(WITHHELD))("%s", (_way, { turns, calls, toolCalls }) => {
    const spend = { totalUsd: 2, calls };

    describe.each([
      { place: "the execution", start: SpendStart },
      { place: "a branch of a launch", start: SpendLaunchStart },
    ])("in $place", ({ start }) => {
      test("its result, its history and its turn hold the spend", async ({ app, mockModel }) => {
        const stores = kept();
        mockModel(SpendAgent).thenReturn(...turns());

        const result = await execute(app, start, DOC);

        const record = stores.record();
        expect(stores.ledgerUsd()).toBe(2);
        expect(result.spend).toMatchObject(spend);
        expect(record.spend).toMatchObject(spend);
        expect(record.toolCalls).toHaveLength(toolCalls);
        expect(agentStepOf(record.steps)).toHaveLength(1);
        const turn = await app
          .resolve(ExecutionRecordRepository)
          .findByTenantIdAndRunId("default", record.executionId);
        expect(turn?.costUsd).toBe(2);
      });
    });

    test("in a child: the child's record holds it", async ({ app, mockModel }) => {
      const stores = kept();
      mockModel(SpendAgent).thenReturn(...turns());

      const result = await execute(app, SpendParentStart, DOC);

      expect(stores.ledgerUsd()).toBe(2);
      expect(result.spend).toMatchObject(spend);
      expect(result.children[0]?.spend).toMatchObject(spend);
      expect(result.children[0]?.toolCalls).toHaveLength(toolCalls);
    });
  });
});
