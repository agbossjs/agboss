/**
 * #1328d: a `--baseline` run is warned of what the baseline ran on that it did not: its profile, its
 * models, and above all its judges — a judge that changed moves the yardstick.
 */
import { describe, expect, it } from "vitest";
import { ComponentKind } from "../../../agboss/src/flow/runtime/records.js";
import { EvalRunMode, type EvalModelUse, type EvalRunReport } from "@agboss/core/eval";
import { environmentWarningsOf } from "../../src/eval/baseline.js";

const use = (component: string, model: string, provider = "openrouter"): EvalModelUse => ({
  component,
  kind: ComponentKind.Agent,
  model,
  provider,
});

const reportOf = (ran: Partial<EvalRunReport>): EvalRunReport => ({ ...ran }) as EvalRunReport;

describe("#1328d: what a baseline ran on", () => {
  it("says nothing when the profile, the models and the judges are the same", () => {
    const same = {
      profile: "prod",
      models: [use("desk-agent", "m1")],
      judges: [use("grounded-judge", "j1")],
    };

    expect(environmentWarningsOf(reportOf(same), reportOf(same))).toEqual([]);
  });

  it("names a judge that moved, a model that moved and a profile that changed", () => {
    const baseline = reportOf({
      profile: "prod",
      models: [use("desk-agent", "m1")],
      judges: [use("grounded-judge", "j1")],
    });
    const run = reportOf({
      profile: "economy",
      models: [use("desk-agent", "m2")],
      judges: [use("grounded-judge", "j1", "local")],
    });

    expect(environmentWarningsOf(baseline, run)).toEqual([
      "the baseline ran on profile prod, this run on economy",
      "model drift: desk-agent ran on openrouter/m1 in the baseline, on openrouter/m2 now",
      "judge drift: grounded-judge ran on openrouter/j1 in the baseline, on local/j1 now — a changed verdict may be the judge's, not the candidate's",
    ]);
  });

  it("a judge only the run has, or only the baseline had, is drift too; a baseline without judges says nothing of them", () => {
    const withJudge = reportOf({ judges: [use("grounded-judge", "j1")], models: [] });
    const without = reportOf({ judges: [], models: [] });
    const noRecord = reportOf({});

    expect(environmentWarningsOf(withJudge, without)).toHaveLength(1);
    expect(environmentWarningsOf(without, withJudge)).toHaveLength(1);
    expect(environmentWarningsOf(noRecord, withJudge)).toEqual([]);
  });

  it("a changed modelSnapshot is drift, of a model and of a judge, and is named with its @snapshot", () => {
    const pinned = (component: string, snapshot?: string): EvalModelUse => ({
      ...use(component, "m1"),
      ...(snapshot === undefined ? {} : { modelSnapshot: snapshot }),
    });
    const baseline = reportOf({
      models: [pinned("desk-agent", "m1-2026-01"), pinned("b")],
      judges: [pinned("grounded-judge", "j1-2026-01")],
    });
    const run = reportOf({
      models: [pinned("desk-agent", "m1-2026-02"), pinned("b")],
      judges: [pinned("grounded-judge")],
    });

    expect(environmentWarningsOf(baseline, run)).toEqual([
      "model drift: desk-agent ran on openrouter/m1@m1-2026-01 in the baseline, on openrouter/m1@m1-2026-02 now",
      "judge drift: grounded-judge ran on openrouter/m1@j1-2026-01 in the baseline, on openrouter/m1 now — a changed verdict may be the judge's, not the candidate's",
    ]);
    expect(environmentWarningsOf(baseline, baseline)).toEqual([]);
  });

  it("names each component that moved, not the first: a component that kept its model beside one that changed", () => {
    const baseline = reportOf({ models: [use("a", "m1"), use("b", "m1")], judges: [] });
    const run = reportOf({ models: [use("a", "m1"), use("b", "m2")], judges: [] });

    expect(environmentWarningsOf(baseline, run)).toEqual([
      "model drift: b ran on openrouter/m1 in the baseline, on openrouter/m2 now",
    ]);
  });

  it("says none of a side that has no such component, in the baseline or now, and none of a run that kept no models", () => {
    const baseline = reportOf({ models: [use("a", "m1"), use("gone", "m1")], judges: [] });
    const run = reportOf({ models: [use("a", "m1"), use("new", "m2")], judges: [] });

    expect(environmentWarningsOf(baseline, run)).toEqual([
      "model drift: gone ran on openrouter/m1 in the baseline, on none now",
      "model drift: new ran on none in the baseline, on openrouter/m2 now",
    ]);
    expect(environmentWarningsOf(reportOf({ models: [use("a", "m1")] }), reportOf({}))).toEqual([
      "model drift: a ran on openrouter/m1 in the baseline, on none now",
    ]);
  });

  it("says none of a profile that is not set, on either side", () => {
    expect(environmentWarningsOf(reportOf({ profile: "prod" }), reportOf({}))).toEqual([
      "the baseline ran on profile prod, this run on none",
    ]);
    expect(environmentWarningsOf(reportOf({}), reportOf({ profile: "prod" }))).toEqual([
      "the baseline ran on profile none, this run on prod",
    ]);
  });

  it("a baseline measured in another mode is said, as a warning, and the runs are compared anyway (decision 137)", () => {
    const fast = reportOf({ mode: EvalRunMode.FastGate });
    const stable = reportOf({ mode: EvalRunMode.StabilityMeasurement });

    expect(environmentWarningsOf(fast, stable)).toEqual([
      "the baseline was measured in fast-gate mode, this run in stability mode: the runs are compared anyway",
    ]);
    expect(environmentWarningsOf(stable, fast)).toEqual([
      "the baseline was measured in stability mode, this run in fast-gate mode: the runs are compared anyway",
    ]);
    expect(environmentWarningsOf(fast, fast)).toEqual([]);
  });

  it("names the profile first, then the mode, then the models", () => {
    const baseline = reportOf({
      profile: "prod",
      mode: EvalRunMode.FastGate,
      models: [use("a", "m1")],
    });
    const run = reportOf({
      profile: "economy",
      mode: EvalRunMode.StabilityMeasurement,
      models: [use("a", "m2")],
    });

    expect(environmentWarningsOf(baseline, run)).toEqual([
      "the baseline ran on profile prod, this run on economy",
      "the baseline was measured in fast-gate mode, this run in stability mode: the runs are compared anyway",
      "model drift: a ran on openrouter/m1 in the baseline, on openrouter/m2 now",
    ]);
  });
});
