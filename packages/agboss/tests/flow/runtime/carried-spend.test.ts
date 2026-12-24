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
import { executionScopeOf } from "../../../src/flow/runtime/carried-scope.js";
import {
  carrySpend,
  handSpendUp,
  markCarriedRecorded,
  replaceSpend,
  spendNotIn,
  takeSpend,
  unrecordedSpendOf,
} from "../../../src/flow/runtime/carried-spend.js";
import { BudgetScope } from "../../../src/index.js";
import { usd } from "../../../src/units/index.js";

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
});
