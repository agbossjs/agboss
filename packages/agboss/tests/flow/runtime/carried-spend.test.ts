import { describe, expect, it } from "vitest";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { LedgerState } from "../../../src/finops/ledger-mark.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import {
  CarriedOrder,
  carriedRecordsOf,
  carryRecords,
} from "../../../src/flow/runtime/carried-records.js";
import {
  executionScopeOf,
  isObject,
  stepScopeOf,
} from "../../../src/flow/runtime/carried-scope.js";
import {
  carrySpend,
  handSpendUp,
  markCarriedRecorded,
  replaceSpend,
  spendNotIn,
  stoppedFailureOf,
  takeSpend,
  tallyCarried,
  unrecordedSpendOf,
} from "../../../src/flow/runtime/carried-spend.js";
import { BudgetScope } from "../../../src/index.js";
import { usd } from "../../../src/units/index.js";
import { vi } from "vitest";
import type { BudgetCheck } from "../../../src/budgets/budget-check.js";
import type { FrameSpec } from "../../../src/flow/context/frame.js";
import { asFixture } from "../../helpers/as-fixture.js";

/** #899: the spend a failure carries until one state holds it — every call of it, and each once. */

const call = (costUsd: number, ledgerId?: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller: "agent:a",
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
  ...(ledgerId === undefined
    ? {}
    : { ledger: { state: LedgerState.Written, ledgerId, madeAt: new Date(0) } }),
});
const paid = (usage: readonly UsageRecord[]) =>
  new StepError.Agent({ agent: "a", message: "down", usage, cause: undefined });
const budget = (usage: readonly UsageRecord[]) =>
  new LimitError.Budget({
    budget: { name: "b" },
    scope: BudgetScope.Tenant,
    key: "acme",
    maxSpend: usd(1),
    spent: usd(2),
    path: [],
    spentUsd: usd(2),
    usage,
  });

describe("#899: the spend a failure carries", () => {
  it("tells calls apart by the call, never by what they cost", () => {
    const [one, twin] = [call(1), call(1)];
    expect(spendNotIn([one, twin], [one])).toEqual([twin]);
    expect(spendNotIn([call(1, "x"), call(1, "y")], [call(1, "x")])).toEqual([call(1, "y")]);
    expect(spendNotIn([one], [])).toEqual([one]);
  });

  it("completes a step's own error: its usage and its spend, the earlier calls first", () => {
    const [earlier, last] = [call(1), call(2)];
    const error = paid([last]);
    carrySpend(error, [earlier, last]);
    expect(error.usage).toEqual([earlier, last]);
    expect(error.spend.totalUsd).toBe(3);
    expect(unrecordedSpendOf(error)).toEqual([earlier, last]);
    carrySpend(error, [earlier]);
    expect(error.usage).toEqual([earlier, last]);
  });

  it("keeps it beside an error that has no usage of its own, and beside nothing that is no object", () => {
    const error = new Error("the scanner is down");
    const [first, second] = [call(1), call(2)];
    carrySpend(error, [second]);
    carrySpend(error, [first]);
    expect(unrecordedSpendOf(error)).toEqual([first, second]);
    expect(Object.keys(error)).toEqual([]);
    carrySpend("down", [first]);
    expect(unrecordedSpendOf("down")).toEqual([]);
  });

  it("never writes on a budget's error: every branch it stops carries a spend of its own", () => {
    const [own, earlier] = [call(1), call(2)];
    const error = budget([own]);
    carrySpend(error, [earlier]);
    expect(error.usage).toEqual([own]);
    expect(unrecordedSpendOf(error)).toEqual([earlier, own]);
  });

  it("is taken off once a state holds it, its usage still readable", () => {
    const error = paid([call(1)]);
    carryRecords(error, { toolCalls: [{} as never] });
    markCarriedRecorded(error);
    expect(unrecordedSpendOf(error)).toEqual([]);
    expect(carriedRecordsOf(error).toolCalls).toEqual([]);
    expect(error.usage).toHaveLength(1);

    const plain = new Error("down");
    carrySpend(plain, [call(1)]);
    markCarriedRecorded(plain);
    expect(unrecordedSpendOf(plain)).toEqual([]);
    markCarriedRecorded(undefined);
  });

  it("carries what was spent after a state took it, and only that", () => {
    const [taken, later] = [call(1), call(2)];
    const error = paid([taken]);
    markCarriedRecorded(error);
    carrySpend(error, [later]);
    expect(unrecordedSpendOf(error)).toEqual([later]);
  });

  it("is replaced as a whole, on any error", () => {
    const [old, whole] = [call(1), [call(2), call(3)]];
    const error = budget([old]);
    carrySpend(error, [call(9)]);
    replaceSpend(error, whole);
    expect(unrecordedSpendOf(error)).toEqual(whole);
    expect(error.usage).toEqual(whole);

    markCarriedRecorded(error);
    replaceSpend(error, whole);
    expect(unrecordedSpendOf(error)).toEqual(whole);

    const plain = new Error("down");
    carrySpend(plain, [old]);
    replaceSpend(plain, whole);
    expect(unrecordedSpendOf(plain)).toEqual(whole);
    replaceSpend("down", whole);
    expect(unrecordedSpendOf("down")).toEqual([]);
  });

  it("is of one scope: another step or execution reads none of it, and takes none of it off", () => {
    const [a, b] = [executionScopeOf("a"), executionScopeOf("b")];
    const error = new Error("down");
    carrySpend(error, [call(1)], a);
    carryRecords(error, { toolCalls: [{} as never] }, CarriedOrder.After, a);

    expect(unrecordedSpendOf(error, b)).toEqual([]);
    expect(carriedRecordsOf(error, b).toolCalls).toEqual([]);
    markCarriedRecorded(error, b);
    expect(unrecordedSpendOf(error, a)).toHaveLength(1);
    expect(carriedRecordsOf(error, a).toolCalls).toHaveLength(1);
  });

  it("counts an error's own usage for the first execution that meets it, and shows no other's", () => {
    const [a, b] = [executionScopeOf("a"), executionScopeOf("b")];
    const [own, earlier, other] = [call(1), call(2), call(3)];
    const error = paid([own]);
    carrySpend(error, [earlier], a);
    expect(error.usage).toEqual([earlier, own]);

    carrySpend(error, [other], b);
    expect(unrecordedSpendOf(error, b)).toEqual([other]);
    expect(error.usage).toEqual([own]);
    expect(unrecordedSpendOf(error, a)).toEqual([earlier, own]);
  });

  it("goes up from a child to its parent with an error both throw", () => {
    const [child, parent] = [executionScopeOf("child"), executionScopeOf("parent")];
    const own = call(1);
    const error = budget([own]);
    const usage = [call(2), ...takeSpend(error, child)];
    handSpendUp(error, usage, child, parent);

    expect(unrecordedSpendOf(error, parent)).toEqual(usage);
    expect(error.usage).toEqual(usage);
    expect(unrecordedSpendOf(error, child)).toEqual([]);
  });

  it("is carried by a frozen error too, which keeps the usage it shows", () => {
    const own = call(1);
    const error = Object.freeze(paid([own]));
    const earlier = call(2);
    carrySpend(error, [earlier]);
    expect(error.usage).toEqual([own]);
    expect(unrecordedSpendOf(error)).toEqual([earlier, own]);
  });

  it("keeps usage configurable across repeated carries and preserves original usage across scopes", () => {
    const [a, b, c] = [executionScopeOf("a"), executionScopeOf("b"), executionScopeOf("c")];
    const [own, first, second, other] = [call(1), call(2), call(3), call(4)];

    const shared = paid([own]);
    carrySpend(shared, [first], a);
    carrySpend(shared, [second], a);
    expect(Object.getOwnPropertyDescriptor(shared, "usage")?.configurable).toBe(true);
    carrySpend(shared, [other], b);
    expect(shared.usage).toEqual([own]);

    // A second execution touching an untouched error leaves its usage intact
    const untouched = paid([own]);
    expect(unrecordedSpendOf(untouched, a)).toEqual([own]);
    expect(unrecordedSpendOf(untouched, b)).toEqual([]);
    expect(untouched.usage).toEqual([own]);

    // Carrying nothing onto an already-taken error leaves its displayed usage intact
    const alreadyTaken = paid([own]);
    takeSpend(alreadyTaken, a);
    carrySpend(alreadyTaken, [], a);
    expect(alreadyTaken.usage).toEqual([own]);

    // Taking from a non-owning scope does not mark the owner's own spend as taken
    const owned = paid([own]);
    expect(unrecordedSpendOf(owned, a)).toEqual([own]);
    expect(takeSpend(owned, b)).toEqual([]);
    expect(unrecordedSpendOf(owned, a)).toEqual([own]);

    // Taking from a non-paid object does not mark it as taken if it later becomes a paid error
    const laterPaid = Object.assign(new Error("plain"), { usage: [own] });
    takeSpend(laterPaid, a);
    Object.setPrototypeOf(laterPaid, StepError.Agent.prototype);
    expect(unrecordedSpendOf(laterPaid, a)).toEqual([own]);

    // handSpendUp does not steal ownership from a third execution
    const thirdOwned = paid([own]);
    expect(unrecordedSpendOf(thirdOwned, c)).toEqual([own]);
    handSpendUp(thirdOwned, [first], a, b);
    expect(unrecordedSpendOf(thirdOwned, c)).toEqual([own]);
  });

  it("scopes distinguish missing frame, omitted itemIndex, and functions/null in isObject", () => {
    expect(stepScopeOf(undefined)).toBe(executionScopeOf(""));
    const withEmpty = stepScopeOf(
      asFixture<FrameSpec>({
        execution: { executionId: "e" },
        step: { nodeId: "n", visitNumber: 1, copyNumber: 0, itemIndex: "" },
      }),
    );
    const withOmitted = stepScopeOf(
      asFixture<FrameSpec>({
        execution: { executionId: "e" },
        step: { nodeId: "n", visitNumber: 1, copyNumber: 0 },
      }),
    );
    expect(withOmitted).toBe(withEmpty);
    expect(isObject(() => undefined)).toBe(true);
    expect(isObject({})).toBe(true);
    expect(isObject(null)).toBe(false);
    expect(isObject("text")).toBe(false);
  });

  it("tallyCarried and stoppedFailureOf tally carried spend only when non-empty and signal is aborted", () => {
    const scope = executionScopeOf("e");
    const frame = {
      execution: { executionId: "e" },
      step: { nodeId: "n", visitNumber: 1, copyNumber: 0 },
    } as FrameSpec;
    const tally = vi.fn((records: readonly UsageRecord[]) =>
      records.map((r) => ({ ...r, caller: `${r.caller}:tallied` })),
    );
    const budgets = asFixture<BudgetCheck>({ tally });

    const empty = new Error("empty");
    tallyCarried(empty, scope, budgets);
    expect(tally).not.toHaveBeenCalled();

    const carried = call(1);
    const err = paid([carried]);
    tallyCarried(err, scope, budgets);
    expect(tally).toHaveBeenCalledWith([carried]);
    expect(unrecordedSpendOf(err, scope).map((r) => r.caller)).toEqual(["agent:a:tallied"]);

    const ans = call(2);
    const plain = new Error("plain");
    tallyCarried(plain, scope, budgets, [ans]);
    expect(tally).toHaveBeenLastCalledWith([ans]);
    expect(unrecordedSpendOf(plain, scope).map((r) => r.caller)).toEqual(["agent:a:tallied"]);

    tally.mockClear();
    const notAborted = new AbortController().signal;
    const aborted = AbortSignal.abort();
    stoppedFailureOf(paid([call(3)]), frame, undefined, budgets);
    stoppedFailureOf(paid([call(3)]), frame, {}, budgets);
    stoppedFailureOf(paid([call(3)]), frame, { signal: notAborted }, budgets);
    expect(tally).not.toHaveBeenCalled();

    const stopped = stoppedFailureOf(paid([call(3)]), frame, { signal: aborted }, budgets);
    expect(tally).toHaveBeenCalledTimes(1);
    expect(unrecordedSpendOf(stopped, stepScopeOf(frame)).map((r) => r.caller)).toEqual([
      "agent:a:tallied",
    ]);
  });
});
