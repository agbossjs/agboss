/**
 * #1558 end to end, with real `ssh-keygen` signatures for the approvals the triage reads: a red run is sorted at $0 —
 * an invariant locked into regression with no question, the rest clustered — the answers of a person draft one unsigned
 * intent change, a draft of `mine-traces` is completed rather than duplicated, nothing is signed and the ledger is
 * byte-identical after, and the free text of the run is never printed without `--show-text`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { intentSurfaceOf, parseIntentChange } from "@agboss/core/internal";
import { agboss, envelope, type AgbossCall } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

const app = (version: "v1" | "v2"): string =>
  new URL(`../fixtures/cli/intent/${version}/intent.application.ts`, import.meta.url).pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "intent-eval-suite";
const LOOKS = `case:${SUITE}/looks-up`;
const GUARD = `case:${SUITE}/guard`;
const DIR = ["eval-suites", "intent-changes", "lookup-workflow"];

function project() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-triage-"));
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  writeProjectTsconfig(dir);
  const keys = mkdtempSync(join(tmpdir(), "agboss-triage-keys-"));
  const alice = join(keys, "alice");
  execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", alice, "-C", "alice"], {
    stdio: "pipe",
  });
  const run = (version: "v1" | "v2", ...argv: string[]): Promise<AgbossCall> =>
    agboss([...argv, "--application", app(version), "--project", dir, "--json"], dir);
  const ledger = (): string => readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8");
  const writeAnswers = (value: unknown): string => {
    mkdirSync(join(dir, ".agboss"), { recursive: true });
    writeFileSync(join(dir, ".agboss", "answers.json"), JSON.stringify(value));
    return join(dir, ".agboss", "answers.json");
  };
  const redRun = async (version: "v1" | "v2"): Promise<string> => {
    const file = join(dir, ".agboss", "red.run.json");
    mkdirSync(join(dir, ".agboss"), { recursive: true });
    await run(version, "eval", "run", "--suite", SUITE, "--report", file);
    return file;
  };
  const triage = (version: "v1" | "v2", report: string, ...argv: string[]) =>
    run(version, "eval", "triage", "--report", report, ...argv);
  return { dir, alice, run, ledger, writeAnswers, redRun, triage };
}

const resultOf = (call: AgbossCall): Record<string, any> =>
  envelope(call).result as Record<string, any>;
const codeOf = (call: AgbossCall): unknown =>
  (envelope(call).error as { code?: string } | undefined)?.code;

/** A project approved at v1 whose v2 rewrite nobody signed: the run is red, the ledger is the one to keep. */
async function redProject() {
  const made = project();
  const { dir, alice, run, redRun, triage, ledger } = made;
  expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
  expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(0);
  const report = await redRun("v2");
  const before = ledger();
  const asked = await triage("v2", report);
  const plan = resultOf(asked);
  const cluster = plan.clusters[0] as { clusterId: string; baseCohorts: string[] };
  const yes = {
    ruleChanged: "yes",
    cohorts: [cluster.baseCohorts[0]],
    newBehaviourWanted: "yes",
    statement: "customers asking about order 7 now get order 8 looked up",
  };
  const answer = (extra: Record<string, unknown>, hash = plan.planHash as string) =>
    made.writeAnswers({ planHash: hash, clusters: [{ clusterId: cluster.clusterId, ...extra }] });
  return { ...made, report, before, asked, plan, cluster, yes, answer };
}

describe.skipIf(!hasOpenSsh)("agboss eval triage sorts a red run at $0 (#1558)", () => {
  it("locks the invariant with no question, asks three of one cluster, and prints structure only until --show-text", async () => {
    const { triage, report, asked, plan } = await redProject();
    expect(asked.code).toBe(0);
    expect(plan.kind).toBe("agboss.eval-triage-plan");
    expect(plan.buckets.regression).toEqual([{ caseId: GUARD, reason: "invariant" }]);
    expect(plan.clusters).toHaveLength(1);
    expect(plan.clusters[0].caseIds).toEqual([LOOKS]);
    expect(plan.clusters[0].questions.map((q: { key: string }) => q.key)).toEqual([
      "ruleChanged",
      "cohorts",
      "newBehaviourWanted",
    ]);
    const offered = plan.clusters[0].questions[1].options.map((o: { value: string }) => o.value);
    expect(offered).toEqual(["region:eu", "*"]);
    expect(asked.stdout).not.toContain("Where is order 7");
    expect(plan.clusters[0].diff.text).toBeUndefined();
    const shown = await triage("v2", report, "--show-text");
    expect(resultOf(shown).clusters[0].diff.text).toMatchObject({
      untrusted: true,
      origin: "eval-output",
    });
  }, 300_000);

  it("refuses an answer that reaches an invariant, one for another plan and one without a statement", async () => {
    const { triage, report, plan, yes, answer, writeAnswers } = await redProject();
    const tamper = writeAnswers({
      planHash: plan.planHash,
      clusters: [{ clusterId: GUARD, ...yes }],
    });
    const forbidden = await triage("v2", report, "--answers", tamper);
    expect([forbidden.code, codeOf(forbidden)]).toEqual([2, "eval.triage-invariant-forbidden"]);
    const security = answer({ ...yes, cohorts: ["security:pii"] });
    expect(codeOf(await triage("v2", report, "--answers", security))).toBe(
      "eval.triage-invariant-forbidden",
    );
    const old = await triage("v2", report, "--answers", answer(yes, "0".repeat(24)));
    expect([old.code, codeOf(old)]).toEqual([2, "eval.triage-stale-plan"]);
    const noText = answer({ ...yes, statement: "   " });
    expect(codeOf(await triage("v2", report, "--answers", noText))).toBe("usage.option-value");
  }, 300_000);

  it("a run that names a workflow like a path is refused, and nothing is written outside the project", async () => {
    const { dir, triage, report, plan } = await redProject();
    const run = JSON.parse(readFileSync(report, "utf8")) as { workflow: { name: string } };
    for (const name of ["../../.github/workflows/x", "/tmp/escape", "a/b"]) {
      run.workflow.name = name;
      const forged = join(dir, ".agboss", "forged.run.json");
      writeFileSync(forged, JSON.stringify(run));
      const refused = await triage("v2", forged);
      expect([refused.code, codeOf(refused)], name).toEqual([2, "eval.triage-path-refused"]);
    }
    expect(plan.workflow).toBe("lookup-workflow");
    expect(existsSync(join(dir, "eval-suites", "intent-changes"))).toBe(false);
    expect(existsSync(join(dir, "..", ".github"))).toBe(false);
  }, 300_000);

  it("a not-sure answer is undecided and writes nothing", async () => {
    const { dir, triage, report, answer } = await redProject();
    const unsure = await triage(
      "v2",
      report,
      "--answers",
      answer({ ruleChanged: "not-sure" }),
      "--write-intents",
    );
    const result = resultOf(unsure);
    expect(result.buckets.undecided).toEqual([{ caseId: LOOKS, reason: "rule-not-sure" }]);
    expect(result.buckets.intentChangeCandidate).toEqual([]);
    expect(existsSync(join(dir, ...DIR))).toBe(false);
  }, 300_000);

  it("yes drafts one unsigned intent change, the answers its evidence, and signs nothing", async () => {
    const { dir, triage, report, answer, yes, ledger, before, plan } = await redProject();
    const done = await triage("v2", report, "--answers", answer(yes), "--write-intents");
    expect(done.code).toBe(0);
    const result = resultOf(done);
    expect(result.buckets.regression).toEqual([{ caseId: GUARD, reason: "invariant" }]);
    expect(result.buckets.intentChangeCandidate).toEqual([{ caseId: LOOKS }]);
    const draft = result.intentDrafts[0] as { id: string; path: string; itemId: string };
    expect(draft.path).toMatch(/^eval-suites\/intent-changes\/lookup-workflow\/.+\.intent\.yaml$/u);
    const parsed = parseIntentChange(readFileSync(join(dir, draft.path), "utf8"), {
      workflow: "lookup-workflow",
      id: draft.id,
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    const cohort = plan.clusters[0].baseCohorts[0] as string;
    expect(parsed.intent.statement).toBe(yes.statement);
    expect(parsed.intent.scope.cohorts).toEqual([cohort]);
    expect(parsed.intent.evidence).toMatchObject([
      { kind: "eval-triage", caseIds: [LOOKS], answers: { ruleChanged: "yes", cohorts: [cohort] } },
    ]);
    expect(intentSurfaceOf(parsed.intent).hash).toMatch(/./u);
    expect(result.commands).toEqual([
      `agboss eval approve --key <your key> --item ${draft.itemId}`,
      `agboss eval approve --key <your key> --item ${LOOKS} --intent lookup-workflow/${draft.id}`,
    ]);
    expect(ledger()).toBe(before);
    expect(done.stdout).not.toContain("Where is order 7");
  }, 300_000);

  it("a draft of mine-traces that agrees with the cluster is completed, its evidence kept; a split cluster is asked one case at a time", async () => {
    const { dir, alice, run, ledger, writeAnswers, redRun, triage } = project();
    expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
    expect((await run("v2", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(0);
    mkdirSync(join(dir, ...DIR), { recursive: true });
    const file = join(dir, ...DIR, "order-8.intent.yaml");
    writeFileSync(
      file,
      `id: order-8
workflow: lookup-workflow
statement: "TODO: say what the task now means"
scope:
  cohorts: [region:eu]
evidence:
  - mineRunId: mine-1
    clusterId: lookup/route
    executionIds: [e1]
    summary: 5 corrections
`,
    );
    const report = await redRun("v2");
    const before = ledger();
    const plan = resultOf(await triage("v2", report));
    expect(plan.buckets.regression.map((one: { caseId: string }) => one.caseId)).toEqual([GUARD]);
    const [cluster] = plan.clusters as {
      clusterId: string;
      agreeingDrafts: { itemId: string; evidenceSummaries: string[] }[];
    }[];
    expect(cluster?.agreeingDrafts).toEqual([
      { itemId: "intent-change:lookup-workflow/order-8", evidenceSummaries: ["5 corrections"] },
    ]);

    // split: the cluster's cases are asked one at a time, the follow-up plan binds the same hash
    const split = writeAnswers({
      planHash: plan.planHash,
      clusters: [{ clusterId: cluster?.clusterId, decision: "split" }],
    });
    const splitting = resultOf(await triage("v2", report, "--answers", split));
    expect(splitting.buckets.undecided).toEqual([
      { caseId: LOOKS, reason: "split-awaits-follow-up" },
    ]);
    expect(splitting.followUp.splitClusters).toEqual([cluster?.clusterId]);
    expect(splitting.followUp.clusters).toHaveLength(1);
    expect(splitting.followUp.clusters[0].clusterId).toMatch(/~/u);

    const answers = writeAnswers({
      planHash: plan.planHash,
      clusters: [
        {
          clusterId: cluster?.clusterId,
          ruleChanged: "yes",
          cohorts: ["region:eu"],
          newBehaviourWanted: "yes",
          statement: "customers asking about order 7 now get order 8 looked up",
        },
      ],
    });
    const done = resultOf(await triage("v2", report, "--answers", answers, "--write-intents"));
    expect(done.intentDrafts).toMatchObject([
      { id: "order-8", completes: "intent-change:lookup-workflow/order-8", written: true },
    ]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("customers asking about order 7 now get order 8");
    expect(text).not.toContain("TODO");
    expect(text).toContain("mineRunId: mine-1");
    expect(text).toContain("kind: eval-triage");
    expect(ledger()).toBe(before);
  }, 300_000);
});
