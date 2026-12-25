/** #1872: what a pass spent, each call once, and a thrown value that is no object carrying its spend. */
import { describe, expect, it } from "vitest";
import type { BudgetCheck } from "../../src/budgets/budget-check.js";
import { LedgerState } from "../../src/finops/ledger-mark.js";
import { joinedSpend, PassSpend } from "../../src/finops/pass-spend.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { carrierOf, executionScopeOf, stepScopeOf } from "../../src/flow/runtime/carried-scope.js";
import {
  carrySpend,
  stoppedFailureOf,
  unrecordedSpendOf,
} from "../../src/flow/runtime/carried-spend.js";
import { failureCarryingStep, type VisitSite } from "../../src/flow/runtime/visit-step.js";
import type { FrameSpec } from "../../src/flow/context/frame.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const spent = (cost: number, ledgerId?: string): UsageRecord =>
  asFixture<UsageRecord>({
    caller: "agent:a",
    costUsd: usd(cost),
    ...(ledgerId === undefined
      ? {}
      : { ledger: { state: LedgerState.Written, ledgerId, madeAt: new Date(0) } }),
  });

describe("#1872: what a pass spent", () => {
  it("gives back what is held nowhere, a call once however often it was tallied", () => {
    const made = new PassSpend();
    const [held, lost] = [spent(1, "p:0"), spent(1, "p:1")];
    expect(made.keep([held, lost])).toEqual([held, lost]);
    made.keep([lost]);

    // read back from a checkpoint: another object, the same entry of the ledger
    expect(made.notIn([spent(1, "p:0")])).toEqual([lost]);
  });

  it("two calls of one cost without a ledger entry are two", () => {
    const made = new PassSpend();
    const [first, second] = [spent(1), spent(1)];
    made.keep([first, second]);

    expect(made.notIn([first])).toEqual([second]);
  });

  it("a child's call under its parent's name is still one; a call it never made is not added", () => {
    const made = new PassSpend();
    const [own, copy, strange] = [spent(1), spent(1), spent(2)];
    made.keep([own]);

    expect(made.renamed(own, copy)).toBe(copy);
    expect(made.renamed(strange, spent(2))).toEqual(strange);

    expect(made.notIn([])).toEqual([copy]);
    expect(made.notIn([copy])).toEqual([]);
  });

  it("another instance's call counts when the ledger names it: a state shows it by that name only", () => {
    const made = new PassSpend();
    const [named, unnamed] = [spent(1, "q:0"), spent(2)];

    expect(made.takenIn([named, unnamed])).toEqual([named, unnamed]);
    expect(made.notIn([])).toEqual([named]);
  });

  it("joined spend holds each call once, keeping the first record", () => {
    const [one, duplicate, two] = [spent(1, "p:0"), spent(99, "p:0"), spent(2, "p:1")];

    const joined = joinedSpend([one], [duplicate, two]);
    expect(joined).toEqual([one, two]);
    expect(joined[0]).toBe(one);
  });

  it("a call that one list holds twice is one, in its first place; two with no id stay two", () => {
    const [one, two] = [spent(1, "p:0"), spent(2, "p:1")];
    const [unnamed, alike] = [spent(1), spent(1)];

    expect(joinedSpend([one, two, spent(1, "p:0")], [unnamed, alike, spent(2, "p:1")])).toEqual([
      one,
      two,
      unnamed,
      alike,
    ]);
  });
});

describe("#1872: a thrown value that is no object", () => {
  it("becomes an error with its text, the value its cause; an object stays itself", () => {
    const error = new Error("x");

    expect(carrierOf(error)).toBe(error);
    expect(carrierOf("out of stock")).toMatchObject({
      message: "out of stock",
      cause: "out of stock",
    });
  });

  it("thrown by a step, it carries what the step spent out of it", () => {
    const frame = asFixture<FrameSpec>({
      execution: { executionId: "e" },
      step: { nodeId: "n", visitNumber: 1, copyNumber: 0 },
    });
    const usage = [spent(1, "p:0")];

    const failure = stoppedFailureOf("out of stock", frame, undefined, asFixture<BudgetCheck>({}));
    carrySpend(failure, usage, stepScopeOf(frame));

    expect(failure).toMatchObject({ message: "out of stock", cause: "out of stock" });
    expect(unrecordedSpendOf(failure, stepScopeOf(frame))).toEqual(usage);
  });
});

describe("#1872: a step that fails after its execution was cancelled", () => {
  it("adds what it spent to what the cancel carries already: they are one error object", () => {
    const frame = asFixture<FrameSpec>({
      execution: { executionId: "e" },
      step: { nodeId: "n", visitNumber: 1, copyNumber: 0, component: { name: "n" } },
    });
    const site = asFixture<VisitSite>({
      frame,
      node: { id: "n", fields: [] },
      state: { path: [], visits: {}, scope: {} },
      startedAt: new Date(0),
      endedAt: new Date(1),
    });
    const [earlier, own, other] = [spent(10, "p:0"), spent(1, "q:0"), spent(2, "q:1")];
    const cancel = new Error("cancelled");
    // the run's end put all the execution spent on it, while the step still worked
    carrySpend(cancel, [earlier, own], executionScopeOf("e"));

    failureCarryingStep(site, cancel, [spent(1, "q:0"), other]);

    expect(unrecordedSpendOf(cancel, executionScopeOf("e"))).toEqual([earlier, own, other]);
  });
});
