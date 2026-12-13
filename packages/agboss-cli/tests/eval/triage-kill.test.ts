/** The corners of the $0 triage (#1558): each message a person reads, each order a plan is told in, each way an answer or a path can be wrong. */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
  sortCases,
  type TriageCaseFacts,
} from "../../src/eval/triage-clusters.js";
import { planOf, questionsOf } from "../../src/eval/triage-questions.js";
import {
  requireIntentPath,
  requireWorkflowFolder,
  writeIntentFiles,
} from "../../src/eval/triage-write.js";

const diff = (checks: readonly string[] = ["a"]): TriageDiff => ({
  untrusted: false,
  failedChecks: checks,
  expected: { requiredTools: [], forbiddenTools: [], invariantTools: [], checks: [] },
  observed: { route: [], tools: [] },
});
const facts = (name: string, extra: Partial<TriageCaseFacts> = {}): TriageCaseFacts => ({
  caseId: `case:s/${name}`,
  workflow: "w-workflow",
  node: "start",
  baseCohorts: ["*", "region:eu"],
  isInvariant: false,
  isStructuralOnly: false,
  agreeingDraftIds: [],
  diff: diff(),
  ...extra,
});
const input = (
  cases: readonly TriageCaseFacts[],
  split: ReadonlySet<string> | "all" = new Set(),
) => ({
  runId: "s@run",
  suite: "s",
  workflow: "w-workflow",
  cases,
  draftSummaries: new Map<string, readonly string[]>(),
  split,
});
const failure = (action: () => unknown): { code?: string; kind?: string; message: string } => {
  try {
    action();
  } catch (error) {
    return {
      code: (error as { code?: string }).code,
      kind: (error as { kind?: string }).kind,
      message: (error as Error).message,
    };
  }
  return { message: "did not throw" };
};
const DAY = "2026-12-13";
const answerFor = (
  plan: TriagePlan,
  extra: Record<string, unknown>,
  id = plan.clusters[0]?.clusterId,
) => ({
  planHash: plan.planHash,
  clusters: [{ clusterId: id, ...extra }],
});
const yes = {
  ruleChanged: "yes",
  cohorts: ["region:eu"],
  newBehaviourWanted: "yes",
  statement: "s",
};
const apply = (
  plan: TriagePlan,
  answers: unknown,
  existing: ReadonlyMap<string, ExistingIntent> = new Map(),
  write = true,
) => applyAnswers({ plan, answers, today: DAY, existing, scopeNodes: [] }, write);
const intentFile = (id: string, extra: Partial<IntentChange> = {}): IntentChange => ({
  id,
  workflow: "w-workflow",
  statement: "TODO",
  scope: { cohorts: [] },
  ...extra,
});

describe("what a person is told", () => {
  it("asks in words and offers yes, no and not sure", () => {
    const [rule, cohorts, wanted] = questionsOf([facts("a")]);
    expect(rule?.text).toBe(
      "Did a business rule, policy, or user expectation intentionally change for these cases?",
    );
    expect(cohorts?.text).toBe("For which cohorts did it change?");
    expect(wanted?.text).toBe(
      "Is the candidate's new outcome what you want for the selected cohort(s)?",
    );
    expect(rule?.options).toEqual([
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
      { value: "not-sure", label: "Not sure" },
    ]);
    expect(wanted?.options).toEqual(rule?.options);
    expect(cohorts?.askedWhen).toEqual({ key: "ruleChanged", equals: "yes" });
    expect(wanted?.askedWhen).toEqual({ key: "ruleChanged", equals: "yes" });
    expect(rule?.askedWhen).toBeUndefined();
  });

  it("refuses answers by name, with the reason, and says which command to see", () => {
    const plan = planOf(input([facts("a"), facts("g", { isInvariant: true })]));
    const id = plan.clusters[0]?.clusterId ?? "";
    const read = (answers: unknown) => failure(() => decisionsOf(plan, answers));
    expect(read("x").message).toContain(
      "--answers: expected an object { planHash, clusters: [...] }",
    );
    expect(read({}).message).toContain(
      "--answers: expected { planHash, clusters: [...] } as the plan wrote it",
    );
    expect(read({ planHash: plan.planHash, clusters: [5] }).message).toContain(
      "every answer is an object",
    );
    expect(read({ planHash: plan.planHash, clusters: [{}] }).message).toContain(
      "every answer names its clusterId",
    );
    expect(read("x").kind).toBe("usage");
    expect(read({}).kind).toBe("usage");
    expect(read({ planHash: "x", clusters: [] }).kind).toBe("usage");
    expect(read(answerFor(plan, yes, "case:s/g")).kind).toBe("usage");
    expect(read("x").message).toContain("see agboss help eval triage");
    expect(read({ planHash: "x", clusters: [] })).toMatchObject({ code: "eval.triage-stale-plan" });
    expect(read({ planHash: "x", clusters: [] }).message).toContain(
      "agboss eval triage: these answers were given for another plan",
    );
    expect(read(answerFor(plan, yes, "case:s/g"))).toMatchObject({
      code: "eval.triage-invariant-forbidden",
    });
    expect(read(answerFor(plan, yes, "case:s/g")).message).toContain(
      "agboss eval triage: an answer targets case:s/g: an invariant is a regression whatever is answered",
    );
    expect(read(answerFor(plan, { ...yes, cohorts: ["security:x"] })).message).toContain(
      `${id} names the cohort security:x`,
    );
    expect(read(answerFor(plan, { ...yes, cohorts: ["region:us"] })).message).toContain(
      `${id}: region:us is not one of the cohorts offered`,
    );
    expect(read(answerFor(plan, { ...yes, cohorts: [] })).message).toContain(
      `${id}: cohorts is the list of cohorts the rule changed for`,
    );
    expect(read(answerFor(plan, { ...yes, statement: "" })).message).toContain(
      `${id}: an intent change needs the person's statement of what changes, 1 to 2000 characters`,
    );
    expect(read(answerFor(plan, { ruleChanged: "?" })).message).toContain(
      `${id}: ruleChanged is one of yes, no, not-sure`,
    );
    expect(read(answerFor(plan, { ...yes, newBehaviourWanted: "?" })).message).toContain(
      `${id}: newBehaviourWanted is one of yes, no, not-sure`,
    );
    expect(read(answerFor(plan, yes, "nope")).message).toContain("nope is no cluster of the plan");
    expect(read({ planHash: plan.planHash, clusters: [{}] }).message).toContain(
      "every answer names its clusterId",
    );
    expect(
      read({
        planHash: plan.planHash,
        clusters: [
          { clusterId: id, ...yes },
          { clusterId: id, ...yes },
        ],
      }).message,
    ).toContain(`${id} is answered twice`);
  });

  it("reads only records, only strings among the targets, and the cohorts as the list they are", () => {
    const plan = planOf(
      input([facts("a", { baseCohorts: ["z:1", "a:1"] }), facts("g", { isInvariant: true })]),
    );
    const id = plan.clusters[0]?.clusterId ?? "";
    const read = (answers: unknown) => failure(() => decisionsOf(plan, answers));
    expect(read(null).code).toBe("usage.option-value");
    expect(read([]).code).toBe("usage.option-value");
    expect(read({ planHash: plan.planHash, clusters: [null] }).code).toBe("usage.option-value");
    expect(read({ planHash: plan.planHash, clusters: [[]] }).code).toBe("usage.option-value");
    expect(read({ planHash: plan.planHash, clusters: [{ clusterId: 5 }] }).code).toBe(
      "usage.option-value",
    );
    // one cohort that is no string spoils the list
    expect(read(answerFor(plan, { ...yes, cohorts: ["a:1", 5] })).code).toBe("usage.option-value");
    // a name that is not a cohort is not offered, even when it is one of the answers' own words
    expect(read(answerFor(plan, { ...yes, cohorts: ["yes"] })).message).toContain(
      "yes is not one of the cohorts",
    );
    // the cohorts come back sorted, once each
    const decided = decisionsOf(
      plan,
      answerFor(plan, { ...yes, cohorts: ["z:1", "a:1", "z:1"] }),
    ).get(id);
    expect(decided).toEqual({ kind: "intent-change", cohorts: ["a:1", "z:1"], statement: "s" });
  });

  it("lets a case of a split cluster be answered, and tells a case already split", () => {
    const plan = planOf(input([facts("a")], "all"));
    const id = plan.clusters[0]?.clusterId ?? "";
    expect(decisionsOf(plan, answerFor(plan, { ruleChanged: "no" })).get(id)).toEqual({
      kind: "regression",
      why: "no-rule-changed",
    });
    expect(
      failure(() => decisionsOf(plan, answerFor(plan, { decision: "split" }))).message,
    ).toContain(`${id} is one case already: it cannot be split`);
    const whole = planOf(input([facts("a")]));
    expect(
      decisionsOf(whole, answerFor(whole, { decision: "split" })).get(
        whole.clusters[0]?.clusterId ?? "",
      ),
    ).toEqual({
      kind: "split",
    });
  });
});

describe("how a plan is told", () => {
  it("names the harness problems in their buckets with their remedies, and every other case is asked", () => {
    const sorted = sortCases([
      facts("j", { attribution: FailureAttribution.JudgeUnreliable }),
      facts("s", { attribution: FailureAttribution.SimulatorInvalid }),
      facts("d", { attribution: FailureAttribution.SuspectedProviderDrift }),
      facts("i", { attribution: FailureAttribution.Inconclusive }),
    ]);
    expect(sorted.judgeUnreliable[0]?.nextStep).toBe(
      "agboss eval calibrate: the judge that scored it is not reliable, so nothing about the case is known yet",
    );
    expect(sorted.simulatorInvalid[0]?.nextStep).toBe(
      "fix the simulator (eval.simulator-invalid) and run the suite again",
    );
    expect(sorted.driftOrInconclusive.map((one) => one.nextStep)).toEqual([
      "run the suite again and verify the provider drift (agboss eval diff): the manifest of the node is unchanged",
      "run the suite again with more runs: the samples do not decide",
    ]);
  });

  it("tells clusters in the order of their ids, cases in the order of their names, whatever order they came in", () => {
    const cases = Array.from({ length: 12 }, (_, n) =>
      facts(`c${String(n).padStart(2, "0")}`, { diff: diff([`check-${String(n)}`]) }),
    );
    const told = (list: readonly TriageCaseFacts[]) =>
      groupCases(list, new Set()).map((one) => one.clusterId);
    const ids = told(cases);
    // the order the groups are first met in is not the order of their ids, or the sort would show nothing
    expect(cases.map((one) => clusterIdOf(one))).not.toEqual(
      [...cases.map((one) => clusterIdOf(one))].sort(),
    );
    expect(ids).toEqual([...ids].sort());
    expect(told([...cases].reverse())).toEqual(ids);
    const together = [facts("z"), facts("m"), facts("a")];
    expect(groupCases(together, new Set())[0]?.cases.map((one) => one.caseId)).toEqual([
      "case:s/a",
      "case:s/m",
      "case:s/z",
    ]);
    const split = groupCases(together, "all").map((one) => one.cases[0].caseId);
    expect(split).toEqual(["case:s/a", "case:s/m", "case:s/z"]);
  });

  it("gives every id a fixed shape and keeps the plan's own parts in its hash", () => {
    const plan = planOf(input([facts("a"), facts("b", { diff: diff(["b"]) })]));
    expect(plan.planHash).toMatch(/^[0-9a-f]{24}$/u);
    for (const cluster of plan.clusters) expect(cluster.clusterId).toMatch(/^c-[0-9a-f]{12}$/u);
    const other = facts("a", {
      diff: { ...diff(), expected: { ...diff().expected, requiredTools: ["t"] } },
    });
    expect(planOf(input([other, facts("b", { diff: diff(["b"]) })])).planHash).not.toBe(
      plan.planHash,
    );
    expect(planOf(input([facts("a")], new Set(["z", "b", "a"]))).splitClusters).toEqual([
      "a",
      "b",
      "z",
    ]);
    expect(planOf(input([facts("a")], "all")).splitClusters).toEqual([]);
    expect(planOf(input([facts("a")], "all")).perCase).toBe(true);
    expect(clusterIdOf(facts("a", { diff: diff([]) }))).toMatch(/^c-[0-9a-f]{12}$/u);
    expect(clusterIdOf(facts("a", { diff: diff([]) }))).not.toBe(
      clusterIdOf(facts("a", { diff: diff(["x"]) })),
    );
  });
});

describe("what the answers draft", () => {
  it("sorts every bucket by case name and every split by cluster id", () => {
    const cases = ["z", "m", "a"].map((n) => facts(n, { diff: diff([`c-${n}`]) }));
    const guard = ["y", "b"].map((n) => facts(n, { isInvariant: true }));
    const plan = planOf(input([...cases, ...guard]));
    const byCheck = (check: string) =>
      plan.clusters.find((one) => one.failedChecks.includes(check))?.clusterId ?? "";
    const done = apply(plan, {
      planHash: plan.planHash,
      clusters: [
        { clusterId: byCheck("c-z"), ruleChanged: "no" },
        { clusterId: byCheck("c-m"), ruleChanged: "no" },
        { clusterId: byCheck("c-a"), ruleChanged: "not-sure" },
      ],
    });
    expect(done.result.buckets.regression.map((one) => one.caseId)).toEqual([
      "case:s/b",
      "case:s/m",
      "case:s/y",
      "case:s/z",
    ]);
    expect(done.result.buckets.regression[0]).toEqual({ caseId: "case:s/b", reason: "invariant" });
    const splitting = apply(plan, {
      planHash: plan.planHash,
      clusters: plan.clusters.map((one) => ({ clusterId: one.clusterId, decision: "split" })),
    });
    expect(splitting.splits).toEqual([...splitting.splits].sort());
    expect(splitting.splits).toHaveLength(3);
    expect(splitting.result.buckets.undecided.map((one) => one.caseId)).toEqual([
      "case:s/a",
      "case:s/m",
      "case:s/z",
    ]);
  });

  it("sorts the cases and clusters of a draft", () => {
    const plan = planOf(
      input([
        facts("z", { diff: diff(["x"]) }),
        facts("a", { diff: diff(["y"]) }),
        facts("m", { diff: diff(["y"]) }),
      ]),
    );
    const done = apply(plan, {
      planHash: plan.planHash,
      clusters: plan.clusters.map((one) => ({ clusterId: one.clusterId, ...yes })),
    });
    const [draft] = done.result.intentDrafts;
    expect(draft?.caseIds).toEqual(["case:s/a", "case:s/m", "case:s/z"]);
    expect(draft?.clusterIds).toEqual([...(draft?.clusterIds ?? [])].sort());
    expect(draft?.clusterIds).toEqual(plan.clusters.map((one) => one.clusterId).sort());
    expect(draft).not.toHaveProperty("completes");
  });

  it("says in its refusal which cohorts would not read, with the command", () => {
    const many = Array.from({ length: 501 }, (_, n) =>
      facts(`c${String(n)}`, { baseCohorts: ["a:1", "b:2"] }),
    );
    const plan = planOf(input(many));
    const refused = failure(() =>
      apply(plan, answerFor(plan, { ...yes, cohorts: ["a:1", "b:2"] })),
    );
    expect(refused.message).toContain("--answers: the intent change for a:1, b:2 would not read:");
    expect(refused.message).toContain("see agboss help eval triage");
  });

  it("names its cohorts as a file name: lower case, a hyphen between words, short, trimmed", () => {
    const idOf = (cohorts: readonly string[]) => {
      const plan = planOf(input([facts("a", { baseCohorts: cohorts })]));
      return apply(plan, answerFor(plan, { ...yes, cohorts })).result.intentDrafts[0]?.id;
    };
    expect(idOf(["Region:EU"])).toBe(`region-eu-${DAY}`);
    expect(idOf(["a:b", "c:d"])).toBe(`a-b-c-d-${DAY}`);
    expect(idOf(["*"])).toBe(`all-${DAY}`);
    expect(idOf(["a:b::c"])).toBe(`a-b-c-${DAY}`);
    expect(idOf(["a:b-"])).toBe(`a-b-${DAY}`);
    expect(idOf([`x:${"a".repeat(33)}-b`])).toBe(`x-${"a".repeat(33)}-${DAY}`);
    expect(idOf([`x:${"b".repeat(60)}`])).toBe(`x-${"b".repeat(34)}-${DAY}`);
  });

  it("completes the first draft by item id, never one a person signed or an absent one, and never one twice", () => {
    const first = "intent-change:w-workflow/aaa";
    const second = "intent-change:w-workflow/zzz";
    const known = (draft: boolean): ExistingIntent => ({ intent: intentFile("x"), isDraft: draft });
    const plan = planOf(
      input([facts("a", { agreeingDraftIds: [second, first, "intent-change:w-workflow/ghost"] })]),
    );
    const existing = new Map<string, ExistingIntent>([
      [first, { intent: intentFile("aaa"), isDraft: true }],
      [second, { intent: intentFile("zzz"), isDraft: true }],
    ]);
    expect(apply(plan, answerFor(plan, yes), existing).result.intentDrafts[0]?.completes).toBe(
      first,
    );
    expect(
      apply(
        plan,
        answerFor(plan, yes),
        new Map([
          [first, known(false)],
          [second, known(true)],
        ]),
      ).result.intentDrafts[0]?.completes,
    ).toBe(second);
    // a ghost only: a new file
    const ghost = planOf(
      input([facts("a", { agreeingDraftIds: ["intent-change:w-workflow/ghost"] })]),
    );
    expect(apply(ghost, answerFor(ghost, yes)).result.intentDrafts[0]).not.toHaveProperty(
      "completes",
    );
    // two candidates of one draft: the second is a new file
    const twice = planOf(
      input([
        facts("a", { agreeingDraftIds: [first] }),
        facts("b", { agreeingDraftIds: [first], diff: diff(["b"]) }),
      ]),
    );
    const done = apply(
      twice,
      {
        planHash: twice.planHash,
        clusters: [
          { clusterId: twice.clusters[0]?.clusterId, ...yes },
          { clusterId: twice.clusters[1]?.clusterId, ...yes, statement: "other" },
        ],
      },
      new Map([[first, { intent: intentFile("aaa"), isDraft: true }]]),
    );
    expect(done.result.intentDrafts.map((one) => one.completes)).toEqual([first, undefined]);
    expect(done.result.intentDrafts[1]?.id).toBe(`region-eu-${DAY}`);
  });

  it("finds a draft the run wrote only by the run and the cluster, over any other evidence", () => {
    const plan = planOf(input([facts("a")]));
    const cluster = plan.clusters[0]?.clusterId ?? "";
    const triage = (runId: string, clusterId: string) => ({
      kind: "eval-triage" as const,
      runId,
      clusterId,
      caseIds: ["case:s/a"],
      answers: {
        ruleChanged: "yes" as const,
        cohorts: ["region:eu"],
        newBehaviourWanted: "yes" as const,
      },
      summary: "x",
    });
    const mine = { mineRunId: plan.runId, clusterId: cluster, executionIds: ["e"], summary: "x" };
    const at = (...evidence: NonNullable<IntentChange["evidence"]>[number][]) =>
      new Map<string, ExistingIntent>([
        [
          "intent-change:w-workflow/old",
          { intent: intentFile("old", { evidence }), isDraft: true },
        ],
      ]);
    const completed = (existing: ReadonlyMap<string, ExistingIntent>) =>
      apply(plan, answerFor(plan, yes), existing).result.intentDrafts[0]?.completes;
    expect(completed(at(triage(plan.runId, cluster)))).toBe("intent-change:w-workflow/old");
    expect(completed(at(triage("another-run", cluster)))).toBeUndefined();
    expect(completed(at(triage(plan.runId, "c-another")))).toBeUndefined();
    expect(completed(at(mine))).toBeUndefined();
    expect(
      completed(
        new Map([["intent-change:w-workflow/old", { intent: intentFile("old"), isDraft: true }]]),
      ),
    ).toBeUndefined();
    // what it keeps: other kinds of evidence, other runs' and clusters' answers; what it replaces: its own, once
    const kept = apply(
      plan,
      answerFor(plan, yes),
      at(
        mine,
        triage("another-run", cluster),
        triage(plan.runId, "c-another"),
        triage(plan.runId, cluster),
      ),
    );
    const out = parseIntentChange(kept.writes[0]?.text ?? "", {
      workflow: "w-workflow",
      id: "old",
    });
    const evidence = out.ok ? out.intent.evidence : undefined;
    expect(
      evidence?.map((one) =>
        one.kind === "eval-triage" ? `${one.runId}|${one.clusterId}` : "mine",
      ),
    ).toEqual([
      "mine",
      "another-run|" + cluster,
      `${plan.runId}|c-another`,
      `${plan.runId}|${cluster}`,
    ]);
  });
});

describe("the plan and the buckets it ends in", () => {
  it("keeps what the precheck sorted in the plan, in its three buckets", () => {
    const plan = planOf(
      input([
        facts("j", { attribution: FailureAttribution.JudgeUnreliable }),
        facts("s", { attribution: FailureAttribution.SimulatorInvalid }),
        facts("d", { attribution: FailureAttribution.Inconclusive }),
        facts("g", { isInvariant: true }),
        facts("t", { isStructuralOnly: true }),
      ]),
    );
    expect(plan.prechecked.judgeUnreliable.map((one) => one.caseId)).toEqual(["case:s/j"]);
    expect(plan.prechecked.simulatorInvalid.map((one) => one.caseId)).toEqual(["case:s/s"]);
    expect(plan.prechecked.driftOrInconclusive.map((one) => one.caseId)).toEqual(["case:s/d"]);
    expect(plan.buckets.regression).toEqual([{ caseId: "case:s/g", reason: "invariant" }]);
    expect(plan.buckets.structural.map((one) => one.caseId)).toEqual(["case:s/t"]);
    expect(plan.clusters).toEqual([]);
  });

  it("tells a case that waits for the follow-up from one that was not answered, and sorts candidates and splits", () => {
    const cases = ["z", "a"].map((n) =>
      facts(n, { diff: diff([`c-${n}`]), baseCohorts: ["*", `r:${n}`] }),
    );
    const plan = planOf(input([...cases, facts("m", { diff: diff(["c-m"]) })]));
    const idOf = (check: string) =>
      plan.clusters.find((one) => one.failedChecks.includes(check))?.clusterId;
    const cohort = (n: string) => `r:${n}`;
    const done = apply(plan, {
      planHash: plan.planHash,
      clusters: [
        { clusterId: idOf("c-z"), ...yes, cohorts: [cohort("z")], statement: "z" },
        { clusterId: idOf("c-a"), ...yes, cohorts: [cohort("a")], statement: "a" },
        { clusterId: idOf("c-m"), decision: "split" },
      ],
    });
    expect(done.result.buckets.intentChangeCandidate.map((one) => one.caseId)).toEqual([
      "case:s/a",
      "case:s/z",
    ]);
    expect(done.result.buckets.undecided).toEqual([
      { caseId: "case:s/m", reason: "split-awaits-follow-up" },
    ]);
    expect(done.splits).toEqual([idOf("c-m")]);
    const none = apply(plan, { planHash: plan.planHash, clusters: [] });
    expect(none.result.buckets.undecided.map((one) => one.reason)).toEqual([
      "no-answer",
      "no-answer",
      "no-answer",
    ]);
    const reversed = apply(plan, {
      planHash: plan.planHash,
      clusters: [...plan.clusters]
        .reverse()
        .map((one) => ({ clusterId: one.clusterId, decision: "split" })),
    });
    expect(reversed.splits).toEqual(plan.clusters.map((one) => one.clusterId).sort());
  });

  it("does not take mining evidence for a triage's own, even when its words are the same", () => {
    const plan = planOf({ ...input([facts("a")]), runId: "undefined" });
    const cluster = plan.clusters[0]?.clusterId ?? "";
    const mine = { mineRunId: "m", clusterId: cluster, executionIds: ["e"], summary: "x" };
    const existing = new Map<string, ExistingIntent>([
      [
        "intent-change:w-workflow/old",
        { intent: intentFile("old", { evidence: [mine] }), isDraft: true },
      ],
    ]);
    const done = apply(plan, answerFor(plan, yes), existing);
    expect(done.result.intentDrafts[0]).not.toHaveProperty("completes");
    const completing = new Map<string, ExistingIntent>([
      [
        "intent-change:w-workflow/old",
        { intent: intentFile("old", { evidence: [mine] }), isDraft: true },
      ],
    ]);
    const agreeing = planOf({
      ...input([facts("a", { agreeingDraftIds: ["intent-change:w-workflow/old"] })]),
      runId: "undefined",
    });
    const kept = apply(agreeing, answerFor(agreeing, yes), completing);
    const text = kept.writes[0]?.text ?? "";
    expect(text).toContain("mineRunId: m");
    expect(text).toContain("kind: eval-triage");
  });
});

describe("the options and the keys", () => {
  it("offers everyone once when a cluster has no cohort of its own", () => {
    const plan = planOf(input([facts("a", { baseCohorts: ["*", "pii:x"] })]));
    const offered = plan.clusters[0]?.questions[1]?.options;
    expect(offered).toEqual([{ value: "*", label: "everyone" }]);
  });

  it("tells one run's cluster from another's whatever the ids are cut at", () => {
    const plan = planOf({ ...input([facts("a")]), runId: "ab" });
    const cluster = plan.clusters[0]?.clusterId ?? "";
    const split = cluster.slice(0, 3);
    const trick = planOf({ ...input([facts("a")]), runId: `ab|${split}` });
    expect(trick.clusters[0]?.clusterId).toBe(cluster);
    const triage = (runId: string, clusterId: string) => ({
      kind: "eval-triage" as const,
      runId,
      clusterId,
      caseIds: ["case:s/a"],
      answers: {
        ruleChanged: "yes" as const,
        cohorts: ["region:eu"],
        newBehaviourWanted: "yes" as const,
      },
      summary: "x",
    });
    // the same letters cut elsewhere are not the same key
    const existing = new Map<string, ExistingIntent>([
      [
        "intent-change:w-workflow/old",
        {
          intent: intentFile("old", { evidence: [triage(`ab|${split}`, cluster.slice(3))] }),
          isDraft: true,
        },
      ],
    ]);
    const done = apply(plan, answerFor(plan, yes), existing);
    expect(done.result.intentDrafts[0]).not.toHaveProperty("completes");
  });
});

describe("where a draft may be written", () => {
  const fresh = () => ({
    root: mkdtempSync(join(tmpdir(), "agboss-kill-root-")),
    outside: mkdtempSync(join(tmpdir(), "agboss-kill-out-")),
  });
  const IN = "eval-suites/intent-changes/w-workflow/a.intent.yaml";
  const refusal = (action: () => unknown) => failure(action);

  it("says why a name or a path is refused", () => {
    expect(
      refusal(() => {
        requireWorkflowFolder("../x");
      }).kind,
    ).toBe("usage");
    const { root } = fresh();
    expect(
      refusal(() => {
        requireWorkflowFolder("../x");
      }).message,
    ).toContain(
      "agboss eval triage: the run names a workflow that is not a folder name: a draft is written under eval-suites/intent-changes/<workflow>/ of the project and nowhere else",
    );
    expect(refusal(() => requireIntentPath(root, "gates.yaml")).message).toContain(
      "gates.yaml is not under eval-suites/intent-changes",
    );
  });

  it("allows the folder of the intent changes to exist, and a folder inside the project that is not it is refused", () => {
    const { root } = fresh();
    mkdirSync(join(root, "eval-suites", "intent-changes"), { recursive: true });
    expect(refusal(() => requireIntentPath(root, IN)).code).toBeUndefined();
    const other = fresh();
    mkdirSync(join(other.root, "elsewhere"), { recursive: true });
    symlinkSync(join(other.root, "elsewhere"), join(other.root, "eval-suites"));
    const refused = refusal(() => requireIntentPath(other.root, IN));
    expect(refused.code).toBe("eval.triage-path-refused");
    expect(refused.message).toContain(`${IN} leads out of eval-suites/intent-changes`);
  });

  it("refuses a link that leads nowhere, a file that is a link, and says so", () => {
    const { root, outside } = fresh();
    mkdirSync(join(root, "eval-suites"), { recursive: true });
    symlinkSync(join(outside, "not-there"), join(root, "eval-suites", "intent-changes"));
    expect(refusal(() => requireIntentPath(root, IN)).message).toContain(`${IN} leads nowhere`);
    expect(
      refusal(() => {
        writeIntentFiles(root, [{ path: IN, text: "x" }]);
      }).code,
    ).toBe("eval.triage-path-refused");
    const linked = fresh();
    mkdirSync(join(linked.root, "eval-suites", "intent-changes", "w-workflow"), {
      recursive: true,
    });
    writeFileSync(join(linked.outside, "t"), "x");
    symlinkSync(join(linked.outside, "t"), join(linked.root, IN));
    expect(refusal(() => requireIntentPath(linked.root, IN)).message).toContain(
      `${IN} is a symbolic link`,
    );
  });
});
