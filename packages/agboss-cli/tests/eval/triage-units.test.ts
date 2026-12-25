/** The $0 triage (#1558) without a project: the precheck order, the clusters, the closed questions, the answers and the drafts they make. */
import { describe, expect, it, vi } from "vitest";
import {
  FailureAttribution,
  parseIntentChange,
  type IntentChange,
  type TriageDiff,
  type TriagePlan,
} from "@agboss/core/internal";
import { decisionsOf } from "../../src/eval/triage-answers.js";
import { applyAnswers, type ExistingIntent } from "../../src/eval/triage-apply.js";
import {
  clusterIdOf,
  groupCases,
  keyCohortsOf,
  sortCases,
  splitIdOf,
  type TriageCaseFacts,
} from "../../src/eval/triage-clusters.js";
import { cohortOptionsOf, planOf, questionsOf } from "../../src/eval/triage-questions.js";

const diff = (checks: readonly string[] = ["trajectory"]): TriageDiff => ({
  untrusted: false,
  failedChecks: checks,
  expected: { requiredTools: [], forbiddenTools: [], invariantTools: [], checks: [] },
  observed: { route: [], tools: [] },
});
const facts = (name: string, extra: Partial<TriageCaseFacts> = {}): TriageCaseFacts => ({
  caseId: `case:refunds/${name}`,
  workflow: "refund-workflow",
  node: "refund-workflow-start",
  baseCohorts: ["*"],
  isInvariant: false,
  isStructuralOnly: false,
  agreeingDraftIds: [],
  diff: diff(),
  ...extra,
});
const EU = ["*", "region:eu"];
const input = (
  cases: readonly TriageCaseFacts[],
  split: ReadonlySet<string> | "all" = new Set(),
) => ({
  runId: "refunds@2026-12-13T00:00:00.000Z",
  suite: "refunds",
  workflow: "refund-workflow",
  cases,
  draftSummaries: new Map<string, readonly string[]>(),
  split,
});

/** The intent change a draft's text says; a text that does not read fails the test. */
function readIntent(text: string, id: string): IntentChange {
  const parsed = parseIntentChange(text, { workflow: "refund-workflow", id });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.intent;
}

describe("the $0 precheck", () => {
  it("routes each harness problem to its remediation, an invariant to regression and a signature of no semantic change to structural, in that order", () => {
    const sorted = sortCases([
      facts("judge", { attribution: FailureAttribution.JudgeUnreliable, isInvariant: true }),
      facts("sim", { attribution: FailureAttribution.SimulatorInvalid }),
      facts("drift", { attribution: FailureAttribution.SuspectedProviderDrift }),
      facts("unsure", { attribution: FailureAttribution.Inconclusive, isStructuralOnly: true }),
      facts("inv", { isInvariant: true, isStructuralOnly: true }),
      facts("struct", { isStructuralOnly: true }),
      facts("asked", { attribution: FailureAttribution.RegressionDetected }),
      facts("plain"),
    ]);
    expect(sorted.judgeUnreliable.map((one) => one.caseId)).toEqual(["case:refunds/judge"]);
    expect(sorted.judgeUnreliable[0]?.nextStep).toContain("agboss eval calibrate");
    expect(sorted.simulatorInvalid[0]?.nextStep).toContain("simulator");
    expect(sorted.driftOrInconclusive.map((one) => one.caseId)).toEqual([
      "case:refunds/drift",
      "case:refunds/unsure",
    ]);
    expect(sorted.driftOrInconclusive[0]?.nextStep).toContain("provider drift");
    expect(sorted.driftOrInconclusive[1]?.nextStep).toContain("more runs");
    expect(sorted.regression).toEqual([{ caseId: "case:refunds/inv", reason: "invariant" }]);
    expect(sorted.structural).toEqual([
      {
        caseId: "case:refunds/struct",
        nextStep:
          'agboss eval approve --kind structural --item case:refunds/struct --reason "<why nothing about what is right moved>"',
      },
    ]);
    expect(sorted.asked.map((one) => one.caseId)).toEqual([
      "case:refunds/asked",
      "case:refunds/plain",
    ]);
  });
});

describe("clusters", () => {
  it("#1757: the cases of a cluster are in one order whatever the locale of the process, for the plan's hash covers it", () => {
    const danish = new Intl.Collator("da");
    const inDanish = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      other: string,
    ) {
      return danish.compare(this, other);
    });
    const [group] = groupCases([facts("z-last"), facts("aa-first")], new Set());
    inDanish.mockRestore();

    expect(group?.cases.map((one) => one.caseId)).toEqual([
      "case:refunds/aa-first",
      "case:refunds/z-last",
    ]);
  });

  it("50 cases with 2 causes are 2 clusters; a case alone, or all of them, can be split", () => {
    const cases = Array.from({ length: 50 }, (_, n) =>
      facts(`c${String(n).padStart(2, "0")}`, { diff: diff([n < 30 ? "trajectory" : "tone"]) }),
    );
    const groups = groupCases(cases, new Set());
    expect(groups.map((one) => one.cases.length).sort()).toEqual([20, 30]);
    const first = groups[0]?.clusterId ?? "";
    const one = groupCases(cases, new Set([first]));
    expect(one).toHaveLength(2 - 1 + (groups[0]?.cases.length ?? 0));
    expect(one.filter((g) => g.splitFrom === first).every((g) => g.cases.length === 1)).toBe(true);
    expect(
      one.filter((g) => g.splitFrom === first).every((g) => g.clusterId.startsWith(`${first}~`)),
    ).toBe(true);
    expect(groupCases(cases, "all")).toHaveLength(50);
    expect(groupCases(cases, new Set(["c-unknown"]))).toHaveLength(2);
    expect(splitIdOf("c-1", "case:x/y")).toBe(splitIdOf("c-1", "case:x/y"));
    expect(splitIdOf("c-1", "case:x/y")).not.toBe(splitIdOf("c-1", "case:x/z"));
  });

  it("what makes a cluster is its workflow, node, non-invariant cohorts, failed checks and agreeing drafts — never the case or the order", () => {
    const base = facts("a", { baseCohorts: EU });
    expect(clusterIdOf(base)).toBe(
      clusterIdOf(facts("b", { baseCohorts: ["region:eu", "*", "pii:x"] })),
    );
    for (const other of [
      facts("a", { workflow: "other-workflow", baseCohorts: EU }),
      facts("a", { node: "other-node", baseCohorts: EU }),
      facts("a", { baseCohorts: ["*", "region:us"] }),
      facts("a", { baseCohorts: EU, diff: diff(["tone"]) }),
      facts("a", { baseCohorts: EU, agreeingDraftIds: ["intent-change:w/x"] }),
    ])
      expect(clusterIdOf(other)).not.toBe(clusterIdOf(base));
    expect(clusterIdOf(facts("a", { agreeingDraftIds: ["b", "a"] }))).toBe(
      clusterIdOf(facts("z", { agreeingDraftIds: ["a", "b"] })),
    );
    expect(clusterIdOf(facts("a", { diff: diff([]) }))).not.toBe(clusterIdOf(facts("a")));
    expect(keyCohortsOf(["security:x", "tag:invariant"])).toEqual(["*"]);
    expect(keyCohortsOf(["b:1", "a:1", "a:1", "*"])).toEqual(["a:1", "b:1"]);
  });
});

describe("the questions and the plan", () => {
  it("offers the cohorts of the cluster without an invariant, and everyone; the second and third are asked once the rule changed", () => {
    const cases = [facts("a", { baseCohorts: ["pii:x", "region:eu", "*", "a:1"] })] as const;
    expect(cohortOptionsOf(cases)).toEqual([
      { value: "a:1", label: "a:1" },
      { value: "region:eu", label: "region:eu" },
      { value: "*", label: "everyone" },
    ]);
    const questions = questionsOf(cases);
    expect(questions.map((one) => [one.key, one.multiple, one.askedWhen?.equals])).toEqual([
      ["ruleChanged", false, undefined],
      ["cohorts", true, "yes"],
      ["newBehaviourWanted", false, "yes"],
    ]);
    expect(questions[0]?.options.map((one) => one.value)).toEqual(["yes", "no", "not-sure"]);
  });

  it("binds answers to the plan: any change of a case or of the text-free parts makes another hash, the free text does not", () => {
    const cases = [facts("a", { baseCohorts: EU })];
    const plan = planOf(input(cases));
    expect(planOf(input(cases)).planHash).toBe(plan.planHash);
    const withText = facts("a", {
      baseCohorts: EU,
      diff: { ...diff(), text: { untrusted: true, origin: "eval-output", excerpts: ["secret"] } },
    });
    expect(planOf(input([withText])).planHash).toBe(plan.planHash);
    expect(planOf(input([...cases, facts("b", { baseCohorts: EU })])).planHash).not.toBe(
      plan.planHash,
    );
    expect(planOf({ ...input(cases), runId: "other" }).planHash).not.toBe(plan.planHash);
    expect(planOf(input(cases, "all")).planHash).not.toBe(plan.planHash);
    const split = planOf(input(cases, new Set(["c-x"])));
    expect(split.splitClusters).toEqual(["c-x"]);
    expect(split.planHash).not.toBe(plan.planHash);
    expect(plan.perCase).toBe(false);
    expect(planOf(input(cases, "all")).perCase).toBe(true);
    expect(plan.clusters[0]).toMatchObject({
      workflow: "refund-workflow",
      node: "refund-workflow-start",
      baseCohorts: ["region:eu"],
      failedChecks: ["trajectory"],
      caseIds: ["case:refunds/a"],
    });
  });

  it("names a draft's evidence in the cluster that agrees with it", () => {
    const draft = "intent-change:refund-workflow/mined";
    const plan = planOf({
      ...input([facts("a", { agreeingDraftIds: [draft] })]),
      draftSummaries: new Map([[draft, ["5 corrections"]]]),
    });
    expect(plan.clusters[0]?.agreeingDrafts).toEqual([
      { itemId: draft, evidenceSummaries: ["5 corrections"] },
    ]);
    expect(
      planOf(input([facts("a", { agreeingDraftIds: [draft] })])).clusters[0]?.agreeingDrafts,
    ).toEqual([{ itemId: draft, evidenceSummaries: [] }]);
  });
});

/** 3 cases a prompt edit broke, 4 of the EU cohort whose refund window moved, 1 invariant. */
const scenario = () => {
  const prompt = ["p1", "p2", "p3"].map((n) => facts(n, { diff: diff(["tone"]) }));
  const window = ["w1", "w2", "w3", "w4"].map((n) =>
    facts(n, { baseCohorts: EU, diff: diff(["refund-window"]) }),
  );
  const guard = facts("guard", { baseCohorts: ["*", "invariant:true"], isInvariant: true });
  return planOf(input([...prompt, ...window, guard]));
};
const clusterOfCheck = (plan: TriagePlan, check: string): string =>
  plan.clusters.find((one) => one.failedChecks.includes(check))?.clusterId ?? "";
const NOW = "2026-12-13";
const apply = (
  plan: TriagePlan,
  clusters: readonly unknown[],
  write = true,
  existing: ReadonlyMap<string, ExistingIntent> = new Map(),
) =>
  applyAnswers(
    { plan, answers: { planHash: plan.planHash, clusters }, today: NOW, existing, scopeNodes: [] },
    write,
  );
const yes = (
  plan: TriagePlan,
  check: string,
  statement = "refund window is 30 days",
  cohorts = ["region:eu"],
) => ({
  clusterId: clusterOfCheck(plan, check),
  ruleChanged: "yes",
  cohorts,
  newBehaviourWanted: "yes",
  statement,
});

describe("the answers", () => {
  it("3 prompt regressions, 4 cases of a policy shift and 1 invariant: one draft covers the cohort's 4, the others are regressions", () => {
    const plan = scenario();
    expect(plan.clusters).toHaveLength(2);
    expect(plan.buckets.regression).toEqual([
      { caseId: "case:refunds/guard", reason: "invariant" },
    ]);
    const applied = apply(plan, [
      { clusterId: clusterOfCheck(plan, "tone"), ruleChanged: "no" },
      yes(plan, "refund-window"),
    ]);
    const { buckets, intentDrafts, commands } = applied.result;
    expect(buckets.regression).toEqual([
      { caseId: "case:refunds/guard", reason: "invariant" },
      { caseId: "case:refunds/p1", reason: "no-rule-changed" },
      { caseId: "case:refunds/p2", reason: "no-rule-changed" },
      { caseId: "case:refunds/p3", reason: "no-rule-changed" },
    ]);
    expect(buckets.intentChangeCandidate.map((one) => one.caseId)).toEqual([
      "case:refunds/w1",
      "case:refunds/w2",
      "case:refunds/w3",
      "case:refunds/w4",
    ]);
    expect(buckets.undecided).toEqual([]);
    expect(intentDrafts).toHaveLength(1);
    const [draft] = intentDrafts;
    expect(draft).toMatchObject({
      workflow: "refund-workflow",
      id: `region-eu-${NOW}`,
      path: `eval-suites/intent-changes/refund-workflow/region-eu-${NOW}.intent.yaml`,
      itemId: `intent-change:refund-workflow/region-eu-${NOW}`,
      cohorts: ["region:eu"],
      written: true,
    });
    expect(applied.writes).toHaveLength(1);
    const parsed = readIntent(applied.writes[0]?.text ?? "", draft?.id ?? "");
    expect(parsed.statement).toBe("refund window is 30 days");
    // the answered cluster's cases are locked in (#1589): a draft covers no neighbour of them
    expect(parsed.scope).toEqual({
      cohorts: ["region:eu"],
      cases: ["case:refunds/w1", "case:refunds/w2", "case:refunds/w3", "case:refunds/w4"],
    });
    expect(parsed.evidence).toEqual([
      {
        kind: "eval-triage",
        runId: plan.runId,
        clusterId: clusterOfCheck(plan, "refund-window"),
        caseIds: ["case:refunds/w1", "case:refunds/w2", "case:refunds/w3", "case:refunds/w4"],
        answers: { ruleChanged: "yes", cohorts: ["region:eu"], newBehaviourWanted: "yes" },
        summary:
          "4 approved case(s) of refunds sorted by a person as an intended change (eval triage)",
      },
    ]);
    expect(commands).toEqual([
      `agboss eval approve --key <your key> --item ${draft?.itemId ?? ""}`,
      `agboss eval approve --key <your key> --item case:refunds/w1,case:refunds/w2,case:refunds/w3,case:refunds/w4 --intent refund-workflow/${draft?.id ?? ""}`,
    ]);
    expect(applied.result.planHash).toBe(plan.planHash);
    expect(applied.splits).toEqual([]);
  });

  it("not-sure is undecided and never a candidate, an unanswered cluster too; no is a regression; the new outcome unwanted is a regression", () => {
    const plan = scenario();
    const tone = clusterOfCheck(plan, "tone");
    const win = clusterOfCheck(plan, "refund-window");
    const sure = apply(plan, [
      { clusterId: tone, ruleChanged: "not-sure" },
      { ...yes(plan, "refund-window"), newBehaviourWanted: "not-sure" },
    ]);
    expect(sure.result.buckets.undecided).toHaveLength(7);
    expect(sure.result.buckets.undecided.map((one) => one.reason)).toEqual([
      "rule-not-sure",
      "rule-not-sure",
      "rule-not-sure",
      "new-behaviour-not-sure",
      "new-behaviour-not-sure",
      "new-behaviour-not-sure",
      "new-behaviour-not-sure",
    ]);
    expect(sure.result.buckets.intentChangeCandidate).toEqual([]);
    expect(sure.writes).toEqual([]);
    expect(sure.result.intentDrafts).toEqual([]);
    const none = apply(plan, []);
    expect(none.result.buckets.undecided.map((one) => one.reason)).toEqual(
      Array(7).fill("no-answer"),
    );
    const unwanted = apply(plan, [{ ...yes(plan, "refund-window"), newBehaviourWanted: "no" }]);
    expect(
      unwanted.result.buckets.regression.filter((one) => one.reason === "new-behaviour-not-wanted"),
    ).toHaveLength(4);
    expect(unwanted.result.buckets.undecided.map((one) => one.caseId)).toHaveLength(3);
    expect(win).not.toBe(tone);
  });

  it("without --write-intents it drafts nothing to disk and prints no signing command; structural cases keep theirs", () => {
    const plan = planOf(
      input([facts("s", { isStructuralOnly: true }), facts("w", { baseCohorts: EU })]),
    );
    const answer = { ...yes(plan, "trajectory") };
    const dry = apply(plan, [answer], false);
    expect(dry.writes).toEqual([]);
    expect(dry.result.intentDrafts).toMatchObject([{ written: false }]);
    expect(dry.result.commands).toEqual([
      'agboss eval approve --kind structural --item case:refunds/s --reason "<why nothing about what is right moved>"',
    ]);
    expect(dry.result.buckets.structural).toEqual([{ caseId: "case:refunds/s" }]);
  });

  it("two clusters of the same cohorts and statement are one intent change; another statement is another file, an id never taken twice", () => {
    const plan = planOf(
      input([
        facts("a", { baseCohorts: EU, diff: diff(["x"]) }),
        facts("b", { baseCohorts: EU, diff: diff(["y"]) }),
        facts("c", { baseCohorts: EU, diff: diff(["z"]) }),
      ]),
    );
    const merged = apply(plan, [yes(plan, "x"), yes(plan, "y"), yes(plan, "z", "something else")]);
    expect(merged.result.intentDrafts).toHaveLength(2);
    const [one, other] = merged.result.intentDrafts;
    expect(one?.caseIds).toEqual(["case:refunds/a", "case:refunds/b"]);
    expect(one?.clusterIds).toHaveLength(2);
    expect(other?.caseIds).toEqual(["case:refunds/c"]);
    expect(other?.id).toBe(`region-eu-${NOW}-2`);
    const taken = new Map<string, ExistingIntent>([
      [
        `intent-change:refund-workflow/region-eu-${NOW}`,
        {
          isDraft: false,
          intent: { id: "x", workflow: "refund-workflow", statement: "s", scope: { cohorts: [] } },
        },
      ],
    ]);
    expect(apply(plan, [yes(plan, "x")], true, taken).result.intentDrafts[0]?.id).toBe(
      `region-eu-${NOW}-2`,
    );
    expect(apply(plan, [yes(plan, "x", "s", ["*"])], true).result.intentDrafts[0]?.id).toBe(
      `all-${NOW}`,
    );
  });

  const MINED_ID = "intent-change:refund-workflow/mined";
  const mined: IntentChange = {
    id: "mined",
    workflow: "refund-workflow",
    statement: "TODO: say",
    scope: { cohorts: [], nodes: ["n1"] },
    evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e1"], summary: "5 corrections" }],
  };
  const agreeing = () =>
    planOf(input([facts("a", { baseCohorts: EU, agreeingDraftIds: [MINED_ID] })]));

  it("completes an agreeing unsigned draft, its evidence and nodes kept", () => {
    const plan = agreeing();
    const existing = new Map<string, ExistingIntent>([
      [MINED_ID, { intent: mined, isDraft: true }],
    ]);
    const done = apply(plan, [yes(plan, "trajectory")], true, existing);
    expect(done.result.intentDrafts).toMatchObject([{ id: "mined", completes: MINED_ID }]);
    const parsed = readIntent(done.writes[0]?.text ?? "", "mined");
    expect(parsed.statement).toBe("refund window is 30 days");
    expect(parsed.scope).toEqual({
      cohorts: ["region:eu"],
      nodes: ["n1"],
      cases: ["case:refunds/a"],
    });
    expect(parsed.evidence?.map((one) => one.kind ?? "mine-traces")).toEqual([
      "mine-traces",
      "eval-triage",
    ]);
  });

  it("never touches a signed intent change: a new file is written beside it", () => {
    const plan = agreeing();
    const signed = new Map([[MINED_ID, { intent: mined, isDraft: false }]]);
    expect(apply(plan, [yes(plan, "trajectory")], true, signed).result.intentDrafts[0]?.id).toBe(
      `region-eu-${NOW}`,
    );
  });

  it("answered again, the same run completes what it wrote, its evidence once", () => {
    const plan = agreeing();
    const first = apply(
      plan,
      [yes(plan, "trajectory")],
      true,
      new Map([[MINED_ID, { intent: mined, isDraft: true }]]),
    );
    const written = readIntent(first.writes[0]?.text ?? "", "mined");
    const again = apply(
      plan,
      [yes(plan, "trajectory")],
      true,
      new Map([[MINED_ID, { intent: written, isDraft: true }]]),
    );
    expect(readIntent(again.writes[0]?.text ?? "", "mined").evidence).toHaveLength(2);
  });

  it("finds the file this run wrote for a cluster by its evidence, never writing it twice", () => {
    const plain = planOf(input([facts("a", { baseCohorts: EU })]));
    const first = apply(plain, [yes(plain, "trajectory")]);
    const id = first.result.intentDrafts[0]?.id ?? "";
    const wrote = readIntent(first.writes[0]?.text ?? "", id);
    const second = apply(
      plain,
      [yes(plain, "trajectory", "reworded")],
      true,
      new Map([[`intent-change:refund-workflow/${id}`, { isDraft: true, intent: wrote }]]),
    );
    expect(second.result.intentDrafts[0]).toMatchObject({
      id,
      completes: `intent-change:refund-workflow/${id}`,
    });
    const reparsed = readIntent(second.writes[0]?.text ?? "", id);
    expect(reparsed.statement).toBe("reworded");
    expect(reparsed.evidence).toHaveLength(1);
  });

  it("an intent change that would not read is refused with the reason", () => {
    const many = Array.from({ length: 501 }, (_, n) => facts(`c${String(n)}`, { baseCohorts: EU }));
    const plan = planOf(input(many));
    let code: string | undefined;
    let message = "";
    try {
      apply(plan, [yes(plan, "trajectory")]);
    } catch (error) {
      code = (error as { code?: string }).code;
      message = (error as Error).message;
    }
    expect(code).toBe("usage.option-value");
    expect(message).toContain("would not read");
  });

  it("records the nodes a node suite ran in the scope it drafts", () => {
    const plan = planOf(input([facts("a", { baseCohorts: EU })]));
    const done = applyAnswers(
      {
        plan,
        answers: { planHash: plan.planHash, clusters: [yes(plan, "trajectory")] },
        today: NOW,
        existing: new Map(),
        scopeNodes: ["refund-agent"],
      },
      true,
    );
    const parsed = readIntent(done.writes[0]?.text ?? "", `region-eu-${NOW}`);
    expect(parsed.scope.nodes).toEqual(["refund-agent"]);
  });

  /** The scope the one answered cluster of two cases drafts, and the draft as the result tells it. */
  const draftOf = (cohortWide: boolean, scopeNodes: readonly string[]) => {
    const plan = planOf(input([facts("b", { baseCohorts: EU }), facts("a", { baseCohorts: EU })]));
    const done = applyAnswers(
      {
        plan,
        answers: { planHash: plan.planHash, clusters: [yes(plan, "trajectory")] },
        today: NOW,
        existing: new Map(),
        scopeNodes,
        cohortWide,
      },
      true,
    );
    const [write] = done.writes;
    const [told] = done.result.intentDrafts;
    return { scope: readIntent(write?.text ?? "", `region-eu-${NOW}`).scope, told };
  };

  it("AC4: locks scope.cases by default and honors --cohort-wide", () => {
    const { scope, told } = draftOf(false, ["refund-agent"]);
    // the sorted case ids of the answered cluster, and the node of a suite of one node
    expect(scope.cases).toEqual(["case:refunds/a", "case:refunds/b"]);
    expect(scope.nodes).toEqual(["refund-agent"]);
    expect(told?.cases).toEqual(["case:refunds/a", "case:refunds/b"]);
    expect(told?.nodes).toEqual(["refund-agent"]);
    const wide = draftOf(true, ["refund-agent"]);
    expect(wide.scope.cases).toBeUndefined();
    expect(wide.scope.nodes).toEqual(["refund-agent"]);
    expect(Object.keys(wide.told ?? {})).not.toContain("cases");
  });

  it("AC4: a suite of a workflow runs many nodes: none is named, the cases still are", () => {
    const { scope, told } = draftOf(false, []);
    expect(scope.nodes).toBeUndefined();
    expect(scope.cases).toEqual(["case:refunds/a", "case:refunds/b"]);
    expect(Object.keys(told ?? {})).not.toContain("nodes");
  });

  it("AC4: the cases of several answered clusters, and the nodes, are told sorted whatever order they came in", () => {
    for (const names of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      const [first, second] = names;
      const plan = planOf(
        input([
          facts(first, { baseCohorts: EU, diff: diff(["refund-window"]) }),
          facts(second, { baseCohorts: EU, diff: diff(["tone"]) }),
        ]),
      );
      const done = applyAnswers(
        {
          plan,
          answers: {
            planHash: plan.planHash,
            clusters: [yes(plan, "tone"), yes(plan, "refund-window")],
          },
          today: NOW,
          existing: new Map(),
          scopeNodes: ["z-agent", "a-agent", "z-agent"],
        },
        true,
      );
      expect(done.result.intentDrafts).toHaveLength(1);
      const scope = readIntent(done.writes[0]?.text ?? "", `region-eu-${NOW}`).scope;
      expect(scope.cases, names.join()).toEqual(["case:refunds/a", "case:refunds/b"]);
      expect(scope.nodes).toEqual(["a-agent", "z-agent"]);
    }
  });
});

describe("answers are untrusted input", () => {
  const plan = () =>
    planOf(input([facts("a", { baseCohorts: EU }), facts("guard", { isInvariant: true })]));
  const codeOf = (action: () => unknown): string | undefined => {
    try {
      action();
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return undefined;
  };
  const run = (clusters: unknown, hash?: string) => () =>
    decisionsOf(plan(), { planHash: hash ?? plan().planHash, clusters });
  const id = (): string => plan().clusters[0]?.clusterId ?? "";
  const good = {
    ruleChanged: "yes",
    cohorts: ["region:eu"],
    newBehaviourWanted: "yes",
    statement: "s",
  };

  it("binds to the plan, refuses the shapes it does not know and an invariant in any form", () => {
    expect(codeOf(() => decisionsOf(plan(), "nope"))).toBe("usage.option-value");
    expect(codeOf(() => decisionsOf(plan(), { planHash: 1, clusters: [] }))).toBe(
      "usage.option-value",
    );
    expect(codeOf(() => decisionsOf(plan(), { planHash: plan().planHash }))).toBe(
      "usage.option-value",
    );
    expect(codeOf(run([], "other"))).toBe("eval.triage-stale-plan");
    expect(codeOf(run([{ clusterId: "case:refunds/guard", ...good }]))).toBe(
      "eval.triage-invariant-forbidden",
    );
    for (const cohort of [
      "invariant:true",
      "security:x",
      "tag:security",
      "path-scope:a",
      "compensation:b",
      "budget:c",
      "tenancy:d",
      "pii:e",
    ])
      expect(codeOf(run([{ clusterId: id(), ...good, cohorts: [cohort] }])), cohort).toBe(
        "eval.triage-invariant-forbidden",
      );
    expect(codeOf(run([{ clusterId: id(), ...good, cohorts: ["region:us"] }]))).toBe(
      "usage.option-value",
    );
    expect(codeOf(run([{ ...good }]))).toBe("usage.option-value");
    expect(codeOf(run([42]))).toBe("usage.option-value");
    expect(codeOf(run([{ clusterId: "c-nope", ...good }]))).toBe("usage.option-value");
    expect(
      codeOf(
        run([
          { clusterId: id(), ...good },
          { clusterId: id(), ruleChanged: "no" },
        ]),
      ),
    ).toBe("usage.option-value");
    for (const bad of [
      { ruleChanged: "maybe" },
      { ...good, ruleChanged: undefined },
      { ...good, newBehaviourWanted: "x" },
      { ...good, cohorts: [] },
      { ...good, cohorts: [1] },
      { ...good, cohorts: "region:eu" },
      { ...good, statement: "" },
      { ...good, statement: 3 },
      { ...good, statement: "x".repeat(2001) },
    ])
      expect(codeOf(run([{ clusterId: id(), ...bad }])), JSON.stringify(bad)).toBe(
        "usage.option-value",
      );
  });

  it("reads each decision, and a statement of exactly the limit", () => {
    const read = (entry: Record<string, unknown>) =>
      decisionsOf(plan(), {
        planHash: plan().planHash,
        clusters: [{ clusterId: id(), ...entry }],
      }).get(id());
    expect(read({ ruleChanged: "no" })).toEqual({ kind: "regression", why: "no-rule-changed" });
    expect(read({ ruleChanged: "not-sure" })).toEqual({ kind: "undecided", why: "rule-not-sure" });
    expect(read({ ...good, newBehaviourWanted: "no" })).toEqual({
      kind: "regression",
      why: "new-behaviour-not-wanted",
    });
    expect(read({ ...good, newBehaviourWanted: "not-sure" })).toEqual({
      kind: "undecided",
      why: "new-behaviour-not-sure",
    });
    expect(
      read({
        ...good,
        cohorts: ["*", "region:eu", "region:eu"],
        statement: "  " + "x".repeat(2000) + " ",
      }),
    ).toEqual({ kind: "intent-change", cohorts: ["*", "region:eu"], statement: "x".repeat(2000) });
    expect(read({ decision: "split" })).toEqual({ kind: "split" });
  });

  it("a split case cannot be split again", () => {
    const split = planOf(input([facts("a", { baseCohorts: EU })], "all"));
    const one = split.clusters[0]?.clusterId ?? "";
    expect(
      codeOf(() =>
        decisionsOf(split, {
          planHash: split.planHash,
          clusters: [{ clusterId: one, decision: "split" }],
        }),
      ),
    ).toBe("usage.option-value");
  });
});
