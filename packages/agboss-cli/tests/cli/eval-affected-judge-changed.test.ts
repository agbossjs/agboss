/**
 * #871 AC3, decisions 107.8 and 144.3: `eval run` on a suite whose judge changed since its baseline was measured ends at $0 with
 * `eval.judge-changed` (exit 8) — before the Judge Gate, the replay session and any agent call — and says which judge and what
 * to run. It is the project's own baseline file and the project's own judge, through the real command; each way the trigger does
 * not hold (`--no-baseline`, `--save-baseline`, a judge as recorded, no baseline) lets the run go on to what it does without it.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;
const SUITE = "judged-eval-suite";
const JUDGE = "text-judge";
const ENV = { AGBOSS_SQLITE_TEST_IDEMPOTENCY: "judge-changed-test-idempotency-secret-0123456789" };

const JUDGE_SOURCE = `
import { Judge, JudgeVerdict } from "@agboss/core";

@Judge({ name: "text-judge", description: "The answer is text", output: WorkflowFinishTextDto })
export class TextJudge {
  judge(): JudgeVerdict {
    return JudgeVerdict.passed();
  }
}
`;

const JUDGED_SUITE = `import { EvalSuite, evalCase, turn } from "@agboss/core/eval";
import { AskWorkflowStart, TextJudge } from "../desk.application.js";

// @ts-expect-error -- a project fixture: its types are the ones \`agboss check\` writes beside it, not the framework's own
@EvalSuite({
  name: "judged-eval-suite",
  description: "Order 7 is looked up, the answer judged",
  start: AskWorkflowStart,
  judges: [TextJudge],
  cases: [evalCase({ name: "looks-order-7-up", turns: [turn({ text: "Where is order 7?" })] })],
})
export class JudgedEvalSuite {}
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The affected fixture project with a suite that has a code judge, and the baseline of that suite: its judge as recorded (`surface`). */
function projectWith(surface: string | undefined, over: object = {}): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-judge-changed-"));
  roots.push(root);
  cpSync(SOURCE, root, { recursive: true });
  const app = join(root, "desk.application.ts");
  writeFileSync(
    app,
    `${readFileSync(app, "utf8").replaceAll("../../../../../agboss/tests/flow/fixtures/", FRAMEWORK_FIXTURES)}${JUDGE_SOURCE}`,
  );
  writeFileSync(join(root, "eval-suites/judged.eval-suite.ts"), JUDGED_SUITE);
  if (surface === undefined) return root;
  mkdirSync(join(root, "eval-suites/baselines"), { recursive: true });
  const section = sectionOf([caseOf("looks-order-7-up")], {
    surfaces: { [`judge:${JUDGE}`]: surface },
    ...over,
  });
  writeFileSync(
    join(root, "eval-suites/baselines", `${SUITE}.baseline.json`),
    baselineTextOf({ ...baselineOf({ core: section, full: section }), suite: SUITE }),
  );
  return root;
}

const run = (root: string, ...args: string[]): Promise<AgbossCall> =>
  agboss(
    [
      "eval",
      "run",
      "--application",
      join(root, "desk.application.ts"),
      "--trigger",
      "local",
      "--json",
      ...args,
    ],
    root,
    ENV,
  );
const codeOf = (call: AgbossCall): string | undefined =>
  (envelope(call).error as { code?: string } | undefined)?.code;

/** The hash `eval surfaces` gives the judge in a project: a baseline that records it holds. */
async function currentSurface(): Promise<string> {
  const root = projectWith(undefined);
  const call = await agboss(
    [
      "eval",
      "surfaces",
      "--suite",
      SUITE,
      "--application",
      join(root, "desk.application.ts"),
      "--json",
    ],
    root,
    ENV,
  );
  const found = (envelope(call).result as { surfaces: { itemId: string; hash: string }[] })
    .surfaces;
  const judge = found.find((one) => one.itemId === `judge:${JUDGE}`);
  if (judge === undefined) throw new Error("no judge surface");
  return judge.hash;
}

describe("eval run: a judge changed since the baseline", () => {
  it("ends at $0 with exit 8, naming the suite and the judge and the rescore to run: nothing was started", async () => {
    const root = projectWith("measured-under-another-judge");

    const call = await run(root, "--suite", SUITE);

    expect(call.code, call.stderr).toBe(8);
    expect(envelope(call).error).toMatchObject({
      code: "eval.judge-changed",
      exitCode: 8,
      nextCommand: "agboss eval rescore-baseline --from-run <run.json> --save-baseline",
      details: { suites: [{ suite: SUITE, judges: [JUDGE] }] },
    });
    expect(call.stderr + call.stdout).toContain(`${SUITE} (${JUDGE})`);
    expect(existsSync(join(root, ".agboss"))).toBe(false);
  });

  it("is the same for --all, which runs every suite on one build", async () => {
    const call = await run(projectWith("old"), "--all");

    expect(call.code, call.stderr).toBe(8);
    expect(codeOf(call)).toBe("eval.judge-changed");
  });

  it("waits for a rescore: a baseline that says so stops the run even where the judge is the one recorded", async () => {
    const call = await run(
      projectWith(await currentSurface(), { pendingRescore: true }),
      "--suite",
      SUITE,
    );

    expect(codeOf(call)).toBe("eval.judge-changed");
    expect(envelope(call).error).toMatchObject({
      details: { suites: [{ suite: SUITE, judges: [JUDGE] }] },
    });
  });

  it("is not asked where the run is not compared: --no-baseline, --save-baseline, a judge as recorded, no baseline", async () => {
    const same = await currentSurface();
    const calls = [
      await run(projectWith("old"), "--suite", SUITE, "--no-baseline"),
      await run(projectWith("old"), "--suite", SUITE, "--save-baseline"),
      await run(projectWith(same), "--suite", SUITE),
      await run(projectWith(undefined), "--suite", SUITE),
    ];

    for (const call of calls) expect(codeOf(call)).not.toBe("eval.judge-changed");
  });

  it("eval surfaces collects suite-only and case-only code @Judge classes without listing them in @Application providers", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-eval-only-judges-"));
    roots.push(root);
    cpSync(SOURCE, root, { recursive: true });
    const app = join(root, "desk.application.ts");
    writeFileSync(
      app,
      readFileSync(app, "utf8").replaceAll(
        "../../../../../agboss/tests/flow/fixtures/",
        FRAMEWORK_FIXTURES,
      ),
    );
    writeFileSync(
      join(root, "eval-suites/eval-only.judges.ts"),
      `import { Judge, JudgeVerdict } from "@agboss/core";
import { WorkflowFinishTextDto } from "@agboss/core/dto";

@Judge({ name: "suite-only-judge", description: "Suite-level code judge", output: WorkflowFinishTextDto })
export class SuiteOnlyJudge {
  judge(): JudgeVerdict {
    return JudgeVerdict.passed();
  }
}

@Judge({ name: "case-only-judge", description: "Case-level code judge", output: WorkflowFinishTextDto })
export class CaseOnlyJudge {
  judge(): JudgeVerdict {
    return JudgeVerdict.passed();
  }
}
`,
    );
    writeFileSync(
      join(root, "eval-suites/eval-only.eval-suite.ts"),
      `import { EvalSuite, evalCase, turn } from "@agboss/core/eval";
import { AskWorkflowStart } from "../desk.application.js";
import { CaseOnlyJudge, SuiteOnlyJudge } from "./eval-only.judges.js";

// @ts-expect-error -- a project fixture
@EvalSuite({
  name: "eval-only-judges-eval-suite",
  description: "Suite with eval-only code judges",
  start: AskWorkflowStart,
  judges: [SuiteOnlyJudge],
  cases: [
    evalCase({
      name: "checks-both-judges",
      turns: [turn({ text: "Where is order 7?" })],
      judges: [CaseOnlyJudge],
    }),
  ],
})
export class EvalOnlyJudgesEvalSuite {}
`,
    );

    const call = await agboss(
      [
        "eval",
        "surfaces",
        "--suite",
        "eval-only-judges-eval-suite",
        "--application",
        app,
        "--json",
      ],
      root,
      ENV,
    );

    expect(call.code, call.stderr).toBe(0);
    const surfaces = (envelope(call).result as { surfaces: { itemId: string; hash: string }[] })
      .surfaces;
    const byId = new Map(surfaces.map((one) => [one.itemId, one.hash]));
    expect(byId.get("judge:suite-only-judge")).toMatch(/^[0-9a-f]{64}$/u);
    expect(byId.get("judge:case-only-judge")).toMatch(/^[0-9a-f]{64}$/u);
  });
});
