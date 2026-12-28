/**
 * #1629 (AC1-AC4): the Markdown verdict of `gate run` — what it tells of each stage and failed case, the commands it
 * points at, that no text of a case, a judge or a hidden set reaches it, where it is written and the template that keeps
 * `contents: read`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { FailureAttribution } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext, CommandOutcome } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { problemsOf } from "../../src/cli/gate-problems.js";
import { summaryInputOf, type GateSummaryInput } from "../../src/cli/gate-summary-input.js";
import { MAX_CASE_ROWS, renderGateSummary } from "../../src/cli/gate-summary.js";
import { summarized, summaryFlagsOf } from "../../src/cli/gate-summary-write.js";
import { holdoutFindingOf, caseVerdictsOf } from "../../src/cli/gate-verdicts.js";
import { codeOf, cellOf, tableOf } from "../../src/cli/markdown-cells.js";

const SENTINELS = [
  "SECRET_CUSTOMER_PII_991",
  "JUDGE_PROSE_QUOTE_992",
  "EVIDENCE_FREE_TEXT_993",
  "HOLDOUT_CASE_ID_994",
] as const;
const [PII, PROSE, EVIDENCE, HOLDOUT] = SENTINELS;

const stage = (name: string, exit = 0) => ({
  stage: name,
  status: exit === 0 ? ("passed" as const) : ("failed" as const),
  exitCode: exit,
});

const base: GateSummaryInput = {
  trigger: "pull-request",
  asData: false,
  exitCode: 0,
  stages: [stage("language"), stage("gate")],
  deferred: [],
  problems: [],
  verdicts: [],
  switched: [],
};

function failingCase(name: string, kind: FailureAttribution | undefined, more = {}) {
  return asFixture<EvalCaseReport>({
    name,
    passHatK: false,
    cohorts: ["*"],
    expectation: { input: PII, expected: PII },
    runResults: [
      {
        passed: false,
        checks: [
          {
            check: "polite-judge",
            kind: EvalCheckKind.Judge,
            status: CheckStatus.Failed,
            reason: `${PROSE} quotes ${PII}`,
          },
        ],
        error: undefined,
        trace: { steps: [PII] },
      },
    ],
    ...(kind === undefined ? {} : { attribution: { kind, ...more } }),
  });
}

const reportOf = (suite: string, cases: readonly EvalCaseReport[]) =>
  asFixture<EvalRunReport>({
    suite,
    workflow: { name: "refunds", version: "1" },
    cases,
    spend: { totalUsd: 1.5 },
  });

const everyAttribution = [
  ...Object.values(FailureAttribution).map((kind) => failingCase(`case-${kind}`, kind)),
  failingCase("case-drift", FailureAttribution.RegressionDetected, {
    intentDriftSuspected: {
      intentChangeIds: ["intent-change:refunds/i1"],
      evidence: [{ summary: EVIDENCE }],
    },
  }),
  failingCase("case-none", undefined),
];

const failedOutcome = (more: Record<string, unknown>, code = "eval.regressed", kind = "quality") =>
  asFixture<CommandOutcome>({
    result: { stages: [stage("eval", 5)], ...more },
    failure: new CliError(kind as "quality", code, `${PII} ${PROSE}`),
  });

describe("#1629 AC1: renders counts, attribution reasons, and next commands", () => {
  const renderAc1 = () =>
    renderGateSummary({
      ...base,
      exitCode: 5,
      code: "eval.regressed",
      stages: [stage("language"), stage("gate"), stage("eval", 5)],
      verdicts: caseVerdictsOf([reportOf("refunds-eval-suite", everyAttribution)]),
      problems: [
        { file: "eval/approvals.jsonl", code: "eval.approval-stale", itemId: "case:s/c" },
        { file: "src/a.ts", code: "workflow.cycle" },
      ],
    });

  it("heads with the verdict, the trigger, the exit code and the code; tables the stages", () => {
    const text = renderAc1();
    expect(text).toContain(
      "## ❌ AGBoss Gate — pull-request (Candidate Stages) (exit 5: ` eval.regressed `)",
    );
    expect(text).toContain("| Stage | Status | Exit |\n| --- | --- | --- |");
    expect(text).toContain("| ` eval ` | failed | ` 5 ` |");
    expect(text).toContain("| ` language ` | passed | ` 0 ` |");
  });

  it("counts the failed cases by attribution, in the order of the attribution, with the drift annotation", () => {
    const text = renderAc1();
    const order = Object.values(FailureAttribution).map((kind) => text.indexOf(`| \` ${kind} \``));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // RegressionDetected holds two cases: the plain one and the one a draft may cover
    expect(text).toContain(
      [
        "| Attribution | Failed Cases | Meaning |",
        "| --- | --- | --- |",
        "| ` judge-unreliable ` | 1 | the judge that scored it is not reliable |",
        "| ` eval.simulator-invalid ` | 1 | the simulator that drove it is invalid |",
        "| ` suspected-provider-drift ` | 1 | the provider may have moved (a suspicion) |",
        "| ` inconclusive ` | 1 | the samples do not decide |",
        "| ` RegressionDetected ` | 2 | the change broke behaviour it did not claim to change |",
        "| ` against-rewritten-expectation ` | 1 | judged against an expectation rewritten under an intent |",
        "| ` unsigned-rewrite ` | 1 | the expectation was rewritten and no intent covers it |",
        "| ` unattributed ` | 1 | no attribution (a project that signs nothing) |",
        "| ` intentDriftSuspected ` | 1 | a draft intent change may cover it: nobody signed it |",
      ].join("\n"),
    );
  });

  it("lists each failed case with its failed checks, its attribution and the command that settles it", () => {
    const text = renderAc1();
    expect(text).toContain("| Suite / Case | Failed Checks | Attribution | Next Step |");
    expect(text).toContain(
      "| ` refunds-eval-suite / case-judge-unreliable ` | ` polite-judge ` | ` judge-unreliable ` | ` npx agboss eval calibrate --judge polite-judge --report .agboss/eval/refunds-eval-suite.run.json ` |",
    );
    expect(text).toContain(
      "` npx agboss eval run --suite refunds-eval-suite --mode stability --runs 5 `",
    );
    expect(text).toContain(
      "` npx agboss eval approve --key <your-key> --item intent-change:refunds/i1 # a draft nobody signed: fix the regression or sign the intent first `",
    );
  });

  it("lists the gate's findings with the commands that settle them", () => {
    const text = renderAc1();
    expect(text).toContain("| File | Code | Item | Next Step |");
    expect(text).toContain(
      "| ` eval/approvals.jsonl ` | ` eval.approval-stale ` | ` case:s/c ` | ` npx agboss eval review --list `<br>` npx agboss eval approve --key <your-key> --item case:s/c ` |",
    );
    expect(text).toContain(
      "| ` src/a.ts ` | ` workflow.cycle ` | - | ` npx agboss explain workflow.cycle ` |",
    );
  });

  it("tells each suite's cases and spend", () => {
    const text = renderAc1();
    expect(text).toContain(
      [
        "| Suite | Cases | Passed | Failed | Spent |",
        "| --- | --- | --- | --- | --- |",
        "| ` refunds-eval-suite ` | 9 | 0 | 9 | $1.5000 |",
      ].join("\n"),
    );
  });
});

describe("#1629: the heading and the folding", () => {
  it("a pass says so; a candidate step and a plain gate differ in their suffix", () => {
    expect(renderGateSummary(base)).toBe(
      [
        "## ✅ AGBoss Gate — pull-request (Candidate Stages) (passed)",
        "",
        "| Stage | Status | Exit |",
        "| --- | --- | --- |",
        "| ` language ` | passed | ` 0 ` |",
        "| ` gate ` | passed | ` 0 ` |",
        "",
      ].join("\n"),
    );
    expect(renderGateSummary({ ...base, trigger: "release" })).toBe(
      [
        "## ✅ AGBoss Gate — release (passed)",
        "",
        "| Stage | Status | Exit |",
        "| --- | --- | --- |",
        "| ` language ` | passed | ` 0 ` |",
        "| ` gate ` | passed | ` 0 ` |",
        "",
      ].join("\n"),
    );
  });

  it("a passed --pr step is folded, naming what it left to the candidate step", () => {
    const text = renderGateSummary({
      ...base,
      asData: true,
      stages: [stage("gate")],
      deferred: ["language", "tests"],
    });

    expect(text).toBe(
      [
        "<details>",
        "<summary>✅ <strong>AGBoss Gate — pull-request (Trusted Base Verification)</strong> · passed (deferred to candidate step: language, tests)</summary>",
        "",
        "| Stage | Status | Exit |",
        "| --- | --- | --- |",
        "| ` gate ` | passed | ` 0 ` |",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
    expect(renderGateSummary({ ...base, asData: true, stages: [stage("gate")] })).toContain(
      "· passed</summary>",
    );
  });

  it("a failed --pr step is open, with the stages it left to the candidate step", () => {
    const text = renderGateSummary({
      ...base,
      asData: true,
      exitCode: 7,
      code: "gate.failed",
      stages: [stage("gate", 7)],
      deferred: ["language"],
    });

    expect(text).not.toContain("<details>");
    expect(text).toContain(
      "## ❌ AGBoss Gate — pull-request (Trusted Base Verification) (exit 7: ` gate.failed `)",
    );
    expect(text).toContain("| ` language ` | deferred | - |");
  });

  it("says the hidden set's gap by its rates and a model switch's regressed suites by their counts", () => {
    const text = renderGateSummary({
      ...base,
      exitCode: 5,
      code: "eval.holdout-gap",
      holdout: { code: "eval.holdout-gap", suite: "s", gap: 0.4, holdoutMaxGap: 0.1 },
      switched: [{ suite: "t", cases: 2 }],
    });

    expect(text).toContain("Holdout: ` eval.holdout-gap ` on ` s `, gap 0.4 (allowed 0.1)");
    expect(text).toContain("Model switch regressed ` t `: 2 case(s)");
    expect(renderGateSummary({ ...base, holdout: { code: "eval.holdout-unavailable" } })).toContain(
      "Holdout: ` eval.holdout-unavailable `\n",
    );
  });
});

describe("#1629: the cap and the escaping", () => {
  it("lists 100 failed cases and counts the rest", () => {
    const cases = Array.from({ length: 150 }, (_, at) =>
      failingCase(`c${String(at)}`, FailureAttribution.RegressionDetected),
    );
    const text = renderGateSummary({
      ...base,
      exitCode: 5,
      code: "eval.regressed",
      verdicts: caseVerdictsOf([reportOf("s", cases)]),
    });

    expect(MAX_CASE_ROWS).toBe(100);
    expect(text.match(/\| ` s \/ c\d+ ` \|/gu)).toHaveLength(100);
    expect(text).toContain("… and 50 more");
    expect(text).toContain("` s / c99 `");
    expect(text).not.toContain("` s / c100 `");
    const exact = renderGateSummary({
      ...base,
      code: "eval.regressed",
      verdicts: caseVerdictsOf([reportOf("s", cases.slice(0, 100))]),
    });
    expect(exact).not.toContain("more");
  });

  it("a name with a pipe, a newline, a backtick or markup stays in its cell", () => {
    const evil = "a|b\nc`d`<script>x</script>";

    expect(cellOf(evil)).toBe("a\\|b c\\`d\\`&lt;script&gt;x&lt;/script&gt;");
    expect(cellOf("a\\b\n\tc")).toBe("a\\\\b c");
    expect(codeOf(evil)).toBe("`` a\\|b c`d`<script>x</script> ``");
    expect(codeOf("a``b\n\tc")).toBe("``` a``b c ```");
    expect(codeOf("plain")).toBe("` plain `");
    expect(tableOf(["h"], [[codeOf(evil)]]).split("\n")).toHaveLength(3);
    const text = renderGateSummary({
      ...base,
      code: "eval.regressed",
      stages: [stage(evil, 5)],
      trigger: "pull-request",
    });
    expect(
      text.split("\n").filter((line) => line.startsWith("|") && line.includes("script")),
    ).toHaveLength(1);
  });

  it("a code that is not one prints as unknown", () => {
    const outcome = failedOutcome({}, `x ${PII}`);

    expect(summaryInputOf("release", outcome, false)).toMatchObject({
      exitCode: 5,
      code: "unknown",
    });
  });

  it("extracts regressed suites from modelSwitch matrix comparisons and defaults missing result to empty lists", () => {
    const outcome = failedOutcome({
      modelSwitch: {
        matrix: {
          comparisons: [
            { suite: "clean", comparison: { regressed: [] } },
            { suite: "moved", comparison: { regressed: ["c1", "c2"] } },
          ],
        },
      },
    });
    expect(summaryInputOf("release", outcome, false).switched).toEqual([
      { suite: "moved", cases: 2 },
    ]);
    const empty = summaryInputOf("release", asFixture<CommandOutcome>({}), false);
    expect(empty).toMatchObject({
      exitCode: 0,
      stages: [],
      deferred: [],
      problems: [],
      verdicts: [],
      switched: [],
    });
    expect("holdout" in empty).toBe(false);
    expect("code" in empty).toBe(false);
  });

  it("renders a dash for failed checks when a failed case names none, joins multiple checks, and omits zero attribution rows", () => {
    const bare = asFixture<EvalCaseReport>({
      name: "bare-case",
      passHatK: false,
      cohorts: [],
      runResults: [{ passed: false, checks: [] }],
    });
    const twoChecks = asFixture<EvalCaseReport>({
      name: "two-checks",
      passHatK: false,
      cohorts: [],
      runResults: [
        {
          passed: false,
          checks: [
            { check: "trajectory", kind: EvalCheckKind.Tools, status: CheckStatus.Failed },
            { check: "polite-judge", kind: EvalCheckKind.Judge, status: CheckStatus.Failed },
          ],
        },
      ],
    });
    const text = renderGateSummary({
      ...base,
      exitCode: 5,
      code: "eval.regressed",
      verdicts: caseVerdictsOf([reportOf("s", [bare, twoChecks])]),
    });
    expect(text).toContain("| ` s / bare-case ` | - | unattributed |");
    expect(text).toContain(
      "| ` s / two-checks ` | ` trajectory `, ` polite-judge ` | unattributed |",
    );
    expect(text).not.toContain("judge-unreliable");
    expect(text).not.toContain("intentDriftSuspected");
  });
});

describe("#1629 AC3: leaks zero sentinel text from cases, judges, or holdout", () => {
  it("every attribution, a holdout gap and the ledger problems tell no text of a case, a judge, evidence or a hidden case", () => {
    const gap = new CliError("quality", "eval.holdout-gap", `gap on ${HOLDOUT}`, {
      details: { suite: "s", gap: 0.3, holdoutMaxGap: 0.1, cases: [HOLDOUT] },
    });
    const outcome = failedOutcome({
      stages: [stage("eval", 5)],
      deferred: ["language"],
      evalVerdicts: caseVerdictsOf([reportOf("refunds-eval-suite", everyAttribution)]),
      holdout: holdoutFindingOf(gap),
      problems: problemsOf(
        [
          "eval.intent-required",
          "eval.intent-scope",
          "eval.intent-after-record",
          "eval.approval-stale",
        ].map((code) => ({
          file: "eval/approvals.jsonl",
          code,
          message: `case:s/c under intent-change:w/i ${PII} ${PROSE} ${HOLDOUT}`,
        })),
      ),
    });

    for (const asData of [false, true]) {
      const text = renderGateSummary(summaryInputOf("release", outcome, asData));
      for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
      expect(text).toContain("eval.intent-after-record");
      expect(text).toContain("eval.holdout-gap");
    }
    // the message of the failure is a prose too: only its code is told
    expect(JSON.stringify(summaryInputOf("release", outcome, false))).not.toContain(PROSE);
  });
});

/** One invoked context: where it was run, its process environment and the project's `.env` merged into `env`. */
function invoked(
  cwd: string,
  values: CommandContext["values"],
  trusted: NodeJS.ProcessEnv,
  more: NodeJS.ProcessEnv = {},
): CommandContext {
  return asFixture<CommandContext>({
    values,
    positionals: ["run", "release"],
    io: { cwd, env: { ...trusted, ...more }, trustedEnv: trusted },
  });
}

const passed = asFixture<CommandOutcome>({ result: { stages: [stage("gate")] } });
const tempDir = (): string => mkdtempSync(join(tmpdir(), "agboss-gate-summary-"));

describe("#1629 AC2: writes to GITHUB_STEP_SUMMARY automatically and honors flags", () => {
  it("appends to the trusted process's GITHUB_STEP_SUMMARY, again on a second call", () => {
    const dir = tempDir();
    const file = join(dir, "step.md");
    const context = invoked(dir, {}, { GITHUB_STEP_SUMMARY: file });

    expect(summarized(context, "release", passed, false)).toBe(passed);
    summarized(context, "release", passed, false);

    const text = readFileSync(file, "utf8");
    expect(text.match(/## ✅ AGBoss Gate — release \(passed\)/gu)).toHaveLength(2);
    expect(text).toMatch(/\n\n## ✅/u);
  });

  it("--no-summary leaves it untouched; nothing is written without the variable or with an empty one", () => {
    const dir = tempDir();
    const file = join(dir, "step.md");

    const disabled = summarized(
      invoked(dir, { "no-summary": true }, { GITHUB_STEP_SUMMARY: file }),
      "release",
      passed,
      false,
    );
    const missing = summarized(invoked(dir, {}, {}), "release", passed, false);
    const empty = summarized(
      invoked(dir, {}, { GITHUB_STEP_SUMMARY: "" }),
      "release",
      passed,
      false,
    );

    expect(disabled).toBe(passed);
    expect(missing).toBe(passed);
    expect(empty).toBe(passed);
    expect(existsSync(file)).toBe(false);
  });

  it("--summary <file> is written relative to where the command was run, in place of GITHUB_STEP_SUMMARY, its folder made", () => {
    const dir = tempDir();
    const env = join(dir, "step.md");

    summarized(
      invoked(dir, { summary: "out/verdict.md" }, { GITHUB_STEP_SUMMARY: env }),
      "release",
      passed,
      false,
    );

    expect(readFileSync(join(dir, "out", "verdict.md"), "utf8")).toContain("## ✅ AGBoss Gate");
    expect(existsSync(env)).toBe(false);
  });

  it("reads GITHUB_STEP_SUMMARY from the process, never from the project's .env", () => {
    const dir = tempDir();
    const planted = join(dir, "planted.md");

    summarized(invoked(dir, {}, {}, { GITHUB_STEP_SUMMARY: planted }), "release", passed, false);

    expect(existsSync(planted)).toBe(false);
  });

  it("an unwritable GITHUB_STEP_SUMMARY is a warning and the verdict stands; an unwritable --summary is a usage error naming no path of the OS", () => {
    const dir = tempDir();
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");

    const warned = summarized(
      invoked(dir, {}, { GITHUB_STEP_SUMMARY: dir }),
      "release",
      passed,
      false,
    );
    const attempt = () =>
      summarized(invoked(dir, { summary: join("blocker", "x.md") }, {}), "release", passed, false);

    expect(warned.result).toBe(passed.result);
    expect(warned.warnings).toEqual(["summary: GITHUB_STEP_SUMMARY not written (EISDIR)"]);
    expect(attempt).toThrow(CliError);
    expect(attempt).toThrow(/--summary blocker.x\.md: not written \(EEXIST\)/u);
    try {
      attempt();
    } catch (error) {
      expect(error).toMatchObject({ kind: "usage", code: "usage.option-value" });
    }
  });

  it("--summary with --no-summary is a usage error, checked on its own", () => {
    const context = invoked(tempDir(), { summary: "a.md", "no-summary": true }, {});

    expect(() => {
      summaryFlagsOf(context);
    }).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message: "--summary and --no-summary are exclusive — see agboss help gate run",
      }),
    );
    expect(() => {
      summaryFlagsOf(invoked(tempDir(), { summary: "a.md" }, {}));
    }).not.toThrow();
    expect(() => {
      summaryFlagsOf(invoked(tempDir(), { "no-summary": true }, {}));
    }).not.toThrow();
  });
});

describe("#1629 AC4: template keeps contents: read and folds passing --pr step 1", () => {
  const template = new URL("../../templates/project/agboss-gate.yml.tmpl", import.meta.url);

  it("asks for contents: read and nothing else, at the workflow and at the job", () => {
    const workflow = parseYaml(readFileSync(template, "utf8")) as {
      permissions: Record<string, string>;
      jobs: Record<string, { permissions?: unknown }>;
    };

    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.values(workflow.jobs).map((job) => job.permissions)).toEqual([undefined]);
    expect(readFileSync(template, "utf8")).not.toMatch(/pull-requests\s*:\s*write/u);
  });

  it("step 1 passing, then step 2 failing, make one summary with step 1 folded and step 2 open", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "step.md");
    const context = invoked(dir, {}, { GITHUB_STEP_SUMMARY: file });
    const stepOne = asFixture<CommandOutcome>({
      result: { stages: [stage("gate")], deferred: ["language", "eval"] },
    });
    const stepTwo = failedOutcome({
      stages: [stage("language"), stage("gate"), stage("eval", 5)],
      evalVerdicts: caseVerdictsOf([
        reportOf("s", [failingCase("c", FailureAttribution.RegressionDetected)]),
      ]),
    });

    summarized(context, "pull-request", stepOne, true);
    summarized(context, "pull-request", stepTwo, false);

    const text = readFileSync(file, "utf8");
    expect(text.indexOf("<details>")).toBeLessThan(text.indexOf("</details>"));
    expect(text.indexOf("</details>")).toBeLessThan(
      text.indexOf("## ❌ AGBoss Gate — pull-request (Candidate Stages)"),
    );
    expect(text.match(/<details>/gu)).toHaveLength(1);
    expect(text).toContain(
      "(Trusted Base Verification)</strong> · passed (deferred to candidate step: language, eval)",
    );
  });
});
