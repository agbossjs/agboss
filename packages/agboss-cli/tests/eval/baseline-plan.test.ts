/**
 * #864: what `--save-baseline` will write, or why it will not — the run must be whole and passing, its
 * surfaces approved, the baseline no worse than the ratchet allows.
 */
import { describe, expect, it } from "vitest";
import {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalBudgetLimit,
  EvalCascade,
  EvalRunMode,
  EvalStopReason,
  EvalTier,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import { ChangeKind, type ApprovalLedgerEntry } from "@agboss/core/internal";
import { planSaveOf, type SavePlanInput } from "../../src/eval/baseline-plan.js";
import { baselineItemIdOf, type WaiverLedger } from "../../src/eval/baseline-waivers.js";
import { baselineOf, caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const NOW = new Date("2031-06-01T00:00:00Z");

const runCase = (name: string, over: Partial<EvalCaseReport> = {}): EvalCaseReport => ({
  name,
  caseHash: `hash-${name}`,
  planned: 2,
  executed: 2,
  passed: 2,
  failed: 0,
  skipped: 0,
  passAtK: true,
  passHatK: true,
  isUnstable: false,
  runResults: [],
  tier: EvalTier.Core,
  cohorts: ["*"],
  metrics: metricsOf(),
  ...over,
});

const reportOf = (
  cases: readonly EvalCaseReport[],
  over: Partial<EvalRunReport> = {},
): EvalRunReport => ({
  kind: EVAL_RUN_KIND,
  schemaVersion: EVAL_RUN_SCHEMA_VERSION,
  suite: "desk-eval-suite",
  application: { name: "desk-application", version: "1.0.0" },
  workflow: { name: "desk-workflow", version: "1.0.0" },
  configHash: "config-1",
  start: "desk-workflow-start",
  runs: 2,
  mode: EvalRunMode.StabilityMeasurement,
  cascade: EvalCascade.StopAtFirstFailure,
  startedAt: new Date(0),
  endedAt: new Date(0),
  cases,
  summary: {
    cases: cases.length,
    passAtK: cases.length,
    passAtKUnknown: 0,
    plannedRuns: cases.length * 2,
    executedRuns: cases.length * 2,
    skippedRuns: 0,
    passHatK: cases.length,
    passHatKUnknown: 0,
    unstable: 0,
    judgeCalls: 0,
    skippedByCascade: 0,
  },
  spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
  ...over,
});

const input = (over: Partial<SavePlanInput> = {}): SavePlanInput => ({
  report: reportOf([runCase("a")]),
  tier: EvalTier.Full,
  existing: undefined,
  surfaces: {
    "suite-policy:desk-eval-suite": "policy-1",
    "judge:quotes": "judge-1",
    "case:desk-eval-suite/a": "c-a",
  },
  blocking: [],
  ledger: undefined,
  waivers: [],
  now: NOW,
  ...over,
});

const failureOf = (plan: ReturnType<typeof planSaveOf>) =>
  "failure" in plan ? plan.failure : undefined;

describe("#864: planSaveOf", () => {
  it("a whole, passing, approved run with no baseline before writes one", () => {
    const plan = planSaveOf(input());

    expect(failureOf(plan)).toBeUndefined();
    expect(
      "baseline" in plan && plan.baseline.sections.full?.cases.map((one) => one.caseId),
    ).toEqual(["a"]);
  });

  it("a run a limit cut short, or with a failing case, is refused first", () => {
    const cut = reportOf(
      [
        runCase("a", {
          stopReason: EvalStopReason.BudgetExceeded,
          skipped: 2,
          executed: 0,
          passAtK: "unknown",
          passHatK: "unknown",
        }),
      ],
      {
        budget: {
          maxTokens: 1,
          spentUsd: usd(0),
          spentTokens: 2,
          exceeded: EvalBudgetLimit.Tokens,
        },
      },
    );
    const broken = reportOf([runCase("a", { passHatK: false })]);

    expect(failureOf(planSaveOf(input({ report: cut })))).toMatchObject({
      kind: "eval-blocked",
      code: "eval.budget-exceeded",
    });
    expect(failureOf(planSaveOf(input({ report: broken })))).toMatchObject({
      kind: "quality",
      code: "eval.baseline-broken",
    });
  });

  it("surfaces the ledger holds against block the save: exit 7, eval.baseline-unsigned, naming each", () => {
    const failure = failureOf(
      planSaveOf(
        input({
          blocking: [
            "[eval.approval-stale] case:desk-eval-suite/a changed",
            "[eval.approval-orphaned] x",
          ],
        }),
      ),
    );

    expect(failure).toMatchObject({ kind: "gate", code: "eval.baseline-unsigned" });
    expect(failure?.message).toContain(
      "[eval.approval-stale] case:desk-eval-suite/a changed; [eval.approval-orphaned] x",
    );
  });

  it("a loosening past the ratchet is refused (exit 7, eval.baseline-loosened) unless a signed waiver allows it", () => {
    const existing = baselineOf({ full: sectionOf([caseOf("a")]), core: sectionOf([caseOf("a")]) });
    const costly = reportOf([runCase("a", { metrics: metricsOf({ usd: 2 }) })]);
    const waiver = {
      recordId: "r-1",
      expiresAt: "2031-07-01T00:00:00.000Z",
      preLooseningMetric: { cost: 1 },
    };

    const refused = planSaveOf(input({ report: costly, existing }));
    const allowed = planSaveOf(input({ report: costly, existing, waivers: [waiver] }));

    expect(failureOf(refused)).toMatchObject({ kind: "gate", code: "eval.baseline-loosened" });
    expect(failureOf(refused)?.message).toContain("cost:");
    expect(failureOf(allowed)).toBeUndefined();
    if (!("baseline" in allowed)) throw new Error("allowed");
    // the loosening is recorded, and the anchor moves to what is now signed
    expect(allowed.baseline.sections.full?.waivers).toEqual([
      { recordId: "r-1", expiresAt: "2031-07-01T00:00:00.000Z" },
    ]);
    expect(allowed.baseline.sections.full?.anchor.a?.usd).toBe(2);
  });

  it("noise within the floor passes and the anchor stays where the signature left it", () => {
    const existing = baselineOf({ full: sectionOf([caseOf("a")]), core: sectionOf([caseOf("a")]) });
    const noisy = reportOf([runCase("a", { metrics: metricsOf({ usd: 1.02 }) })]);

    const plan = planSaveOf(input({ report: noisy, existing }));

    if (!("baseline" in plan)) throw new Error("planned");
    expect(plan.baseline.sections.full?.cases[0]?.metrics?.usd).toBe(1.02);
    expect(plan.baseline.sections.full?.anchor.a?.usd).toBe(1);
  });

  it("a waiver that expired while the baseline is still worse blocks every save (exit 7, eval.waiver-expired)", () => {
    const entry: ApprovalLedgerEntry = {
      recordId: "r-1",
      itemId: baselineItemIdOf("desk-eval-suite"),
      itemKind: "baseline",
      surfaceHash: "s",
      previousRecordIds: [],
      changeKind: ChangeKind.Waiver,
      preLooseningMetric: { cost: 1 },
      expiresAt: "2031-05-01T00:00:00Z",
    };
    const ledger: WaiverLedger = {
      records: new Map([
        [
          "r-1",
          { entry, signer: { status: "active" }, batch: { timestamp: "2031-04-20T00:00:00Z" } },
        ],
      ]),
    };
    const existing = baselineOf({
      full: sectionOf([caseOf("a", { metrics: metricsOf({ usd: 3 }) })]),
    });

    const failure = failureOf(planSaveOf(input({ existing, ledger })));

    expect(failure).toMatchObject({ kind: "gate", code: "eval.waiver-expired" });
    expect(failure?.message).toContain(
      "waiver r-1 expired 2031-05-01T00:00:00Z and cost is still worse than it recorded",
    );
  });

  describe("which sections an expired waiver is read against", () => {
    const expiredLedger = (): WaiverLedger => ({
      records: new Map([
        [
          "r-1",
          {
            entry: {
              recordId: "r-1",
              itemId: baselineItemIdOf("desk-eval-suite"),
              itemKind: "baseline",
              surfaceHash: "s",
              previousRecordIds: [],
              changeKind: ChangeKind.Waiver,
              preLooseningMetric: { cost: 1 },
              expiresAt: "2031-05-01T00:00:00Z",
            },
            signer: { status: "active" },
            batch: { timestamp: "2031-04-20T00:00:00Z" },
          },
        ],
      ]),
    });
    const dear = () => sectionOf([caseOf("a", { metrics: metricsOf({ usd: 3 }) })]);
    const cheap = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 0.5 }) })]);

    it("a core save is refused for a core section still worse than the waiver recorded", () => {
      const existing = baselineOf({ core: dear() });

      expect(
        failureOf(planSaveOf(input({ tier: EvalTier.Core, existing, ledger: expiredLedger() }))),
      ).toMatchObject({ code: "eval.waiver-expired" });
    });

    it("a core save does not read the full section: what it does not write, it does not answer for", () => {
      const existing = baselineOf({ core: cheap, full: dear() });

      const report = reportOf([runCase("a", { metrics: metricsOf({ usd: 0.5 }) })]);

      expect(
        failureOf(
          planSaveOf(input({ tier: EvalTier.Core, existing, ledger: expiredLedger(), report })),
        ),
      ).toBeUndefined();
    });

    it("a full save is refused for the full section alone, and for the core section alone", () => {
      for (const existing of [
        baselineOf({ core: cheap, full: dear() }),
        baselineOf({ core: dear(), full: cheap }),
      ])
        expect(
          failureOf(planSaveOf(input({ tier: EvalTier.Full, existing, ledger: expiredLedger() }))),
        ).toMatchObject({ code: "eval.waiver-expired" });
    });
  });

  it("a core save checks and writes the core section only", () => {
    const existing = baselineOf({
      full: sectionOf([caseOf("a"), caseOf("b", { tier: EvalTier.Full })]),
      core: sectionOf([caseOf("a")]),
    });
    // a regression in a full-tier case is not in this run: the full section is not rewritten, so not checked
    const plan = planSaveOf(
      input({ tier: EvalTier.Core, existing, report: reportOf([runCase("a")]) }),
    );

    if (!("baseline" in plan)) throw new Error("planned");
    expect(plan.baseline.sections.full).toBe(existing.sections.full);
    expect(plan.baseline.sections.core?.cases.map((one) => one.caseId)).toEqual(["a"]);
  });

  it("names every blocking surface and every worse metric, each in one message", () => {
    const existing = baselineOf({ full: sectionOf([caseOf("a")]), core: sectionOf([caseOf("a")]) });
    const worse = reportOf([runCase("a", { metrics: metricsOf({ usd: 2, tokens: 300 }) })]);

    expect(
      failureOf(planSaveOf(input({ blocking: ["x is stale", "y is unsigned"] })))?.message,
    ).toBe("no baseline was saved: x is stale; y is unsigned");
    // a full save writes both sections, so each is checked: the metrics come once per section, joined with "; "
    const message = failureOf(planSaveOf(input({ report: worse, existing })))?.message;
    expect(message).toBe(
      "no baseline was saved: it would be worse than the signed one — " +
        [0, 1]
          .map(
            () =>
              "cost: cost is 4.000 over the common cases, past the 3% noise floor over the anchor's 2.000; " +
              "tokens: tokens is 600.0 over the common cases, past the 3% noise floor over the anchor's 200.0",
          )
          .join("; ") +
        " — a signed waiver in eval/approvals.jsonl records the loosening",
    );
  });

  it("names every expired waiver with its date and metric", () => {
    const record = (id: string, metric: string, expiresAt: string) =>
      [
        id,
        {
          entry: {
            recordId: id,
            itemId: baselineItemIdOf("desk-eval-suite"),
            itemKind: "baseline",
            surfaceHash: "s",
            previousRecordIds: [],
            changeKind: ChangeKind.Waiver,
            preLooseningMetric: { [metric]: 1 },
            expiresAt,
          } as ApprovalLedgerEntry,
          signer: { status: "active" },
          batch: { timestamp: "2031-04-20T00:00:00Z" },
        },
      ] as const;
    const ledger = asFixture<WaiverLedger>({
      records: new Map([
        record("r-1", "cost", "2031-05-01T00:00:00Z"),
        record("r-2", "tokens", "2031-05-02T00:00:00Z"),
      ]),
    });
    const existing = baselineOf({
      full: sectionOf([caseOf("a", { metrics: metricsOf({ usd: 3, tokens: 900 }) })]),
    });

    const message = failureOf(planSaveOf(input({ existing, ledger })))?.message;

    expect(message).toContain("waiver r-1 expired 2031-05-01T00:00:00Z and cost is still worse");
    expect(message).toContain(
      "; waiver r-2 expired 2031-05-02T00:00:00Z and tokens is still worse",
    );
    expect(message?.endsWith(" — restore the baseline, or sign a new waiver")).toBe(true);
  });

  it("writes sections with no waivers when none allowed anything, and a core save settles its anchor", () => {
    const existing = baselineOf({ full: sectionOf([caseOf("a")]), core: sectionOf([caseOf("a")]) });
    const noisy = reportOf([runCase("a", { metrics: metricsOf({ usd: 1.02 }) })]);

    const plan = planSaveOf(input({ tier: EvalTier.Core, report: noisy, existing }));

    if (!("baseline" in plan)) throw new Error("planned");
    expect(plan.baseline.sections.core).not.toHaveProperty("waivers");
    expect(plan.baseline.sections.core?.anchor.a?.usd).toBe(1);
    expect(plan.baseline.sections.core?.cases[0]?.metrics?.usd).toBe(1.02);
  });
});
