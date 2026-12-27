import { describe, expect, it, vi } from "vitest";
import { FencedHolders } from "../../../src/app/handed-over.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { RecordedError } from "../../../src/core/error-record.js";
import { LedgerState } from "../../../src/finops/ledger-mark.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { unrecordedSpendOf } from "../../../src/flow/runtime/carried-spend.js";
import { RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";
import type { StoredToolCall, ToolTask } from "../../../src/graph/agent-loop/state.js";
import { failedTaskOf } from "../../../src/graph/agent-loop/tool-failure.js";
import { storedFailureOf } from "../../../src/graph/agent-loop/tool-stops.js";
import { GraphInterrupt } from "../../../src/langchain-adapter/graph.js";
import { usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

/** #899: a tool call whose failure fails the step is stored with what it did and spent, for the collect node. */

const call = (caller: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(1),
  costSource: CostSource.Api,
});

/** A meter that writes each spend to its ledger under an id of its own. */
const meter = () => {
  const written: string[] = [];
  const tally = (usage: readonly UsageRecord[]) =>
    usage.map((record) => {
      written.push(record.caller);
      const ledgerId = String(written.length);
      return { ...record, ledger: { state: LedgerState.Written, ledgerId, madeAt: new Date(0) } };
    });
  return { written, deps: { budgets: { tally } } as never };
};

const LOOP = [call("agent:a")];
const TASK = asFixture<ToolTask>({
  callId: "c1",
  tool: "fetch-tool",
  args: {},
  runId: "run-1",
  budget: { usage: [], path: [], loop: LOOP },
});
const newCall = (parts: object = {}) => ({
  usage: [],
  searches: [],
  signal: undefined,
  ...parts,
});

/** The update as plain values: a task never overwrites a channel. */
const storedBy = (...args: Parameters<typeof failedTaskOf>) =>
  failedTaskOf(...args) as {
    readonly usage?: readonly UsageRecord[];
    readonly results?: Readonly<Record<string, StoredToolCall>>;
    readonly callRecords?: unknown;
  };

describe("#899: a tool call whose failure fails the step", () => {
  it("is stored with its spend, tallied once: the tool's and the failure's own, nothing left on the error", () => {
    const { written, deps } = meter();
    const error = new StepError.FileMaskingFailed({
      agent: "a",
      reason: "no answer",
      usage: [...LOOP, call("files:redactor")],
    });

    const update = storedBy(deps, TASK, error, newCall({ usage: [call("tool:fetch-tool")] }));

    expect(update.usage?.map(({ caller }) => caller)).toEqual([
      "tool:fetch-tool",
      "files:redactor",
    ]);
    expect(written).toEqual(["files:redactor"]);
    // the collect node, which throws it, gives it the whole loop's: these are in the loop's state now
    expect(unrecordedSpendOf(error)).toEqual([]);
    expect(update.results?.c1?.failure).toMatchObject({ code: "step.file-masking-failed" });
    expect(update.results?.c1?.content).toBe("");
    expect("searches" in (update.results?.c1 ?? {})).toBe(false);
    expect(update.callRecords).toBeUndefined();
    expect(storedFailureOf("run-1", "c1", update.results?.c1?.failure as never)).toBe(error);
  });

  it("is rebuilt from its record after a restart, when no process holds the error", () => {
    const update = storedBy(meter().deps, TASK, new Error("the scanner is down"), newCall());
    const failure = update.results?.c1?.failure;
    if (failure === undefined) throw new Error("nothing was stored");

    const rebuilt = storedFailureOf("another-process", "c1", failure);

    expect(rebuilt).toBeInstanceOf(RecordedError);
    expect(rebuilt.message).toContain("the scanner is down");
  });

  it("keeps the call's record and its searches", () => {
    const record = { step: { nodeId: "a" } };
    const searches = [{ rag: "docs" }];
    const update = storedBy(
      meter().deps,
      TASK,
      new Error("down"),
      newCall({ record: () => record, searches }),
    );
    expect(update.callRecords).toEqual({ c1: record });
    expect(update.results?.c1?.searches).toEqual(searches);
  });

  it("throws on what is no failure of the step, with what the loop and the call spent", () => {
    const own = call("tool:fetch-tool");
    const aborted = AbortSignal.abort(new Error("a sibling failed"));
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "e1" });
    const fenced = new ExecutionError.Fenced({
      scopeKey: "s",
      token: 1,
      reason: "fenced",
    } as never);
    const cancelFenced = new ExecutionError.CancelFenced({
      scopeKey: "s",
      token: 1,
      reason: "cancelled",
    } as never);
    const held = new RequiredInputMissingError({ node: "n", field: "f", producers: [] });
    const wrappedFenced = new Error("wrapped", { cause: fenced });
    const wrappedCancelFenced = new Error("wrapped-cancel", { cause: cancelFenced });
    const stopHolder = vi.fn();
    const holders = new FencedHolders("s", stopHolder);
    holders.hold(1);
    try {
      for (const [error, signal] of [
        [new Error("aborted"), aborted],
        [lost, undefined],
        [wrappedFenced, undefined],
        [cancelFenced, undefined],
        [wrappedCancelFenced, undefined],
        [held, undefined],
      ] as const) {
        expect(() =>
          failedTaskOf(meter().deps, TASK, error, newCall({ usage: [own], signal })),
        ).toThrow(error);
        expect(unrecordedSpendOf(error)).toEqual([...LOOP, own]);
      }
      expect(stopHolder).toHaveBeenCalledWith(fenced);
    } finally {
      holders.forget();
    }

    const interrupt = new GraphInterrupt([]);
    expect(() => failedTaskOf(meter().deps, TASK, interrupt, newCall({ usage: [own] }))).toThrow(
      interrupt,
    );
    expect(unrecordedSpendOf(interrupt)).toEqual([]);

    const noBudgetTask = asFixture<ToolTask>({
      callId: "c2",
      tool: "fetch-tool",
      args: {},
      runId: "run-1",
    });
    const update = storedBy(
      meter().deps,
      noBudgetTask,
      new Error("boom"),
      newCall({ usage: [own] }),
    );
    expect(update.usage).toEqual([own]);

    const stoppedNoBudget = new Error("aborted-no-budget");
    expect(() =>
      failedTaskOf(
        meter().deps,
        noBudgetTask,
        stoppedNoBudget,
        newCall({ usage: [own], signal: aborted }),
      ),
    ).toThrow(stoppedNoBudget);
    expect(unrecordedSpendOf(stoppedNoBudget)).toEqual([own]);
  });
});
