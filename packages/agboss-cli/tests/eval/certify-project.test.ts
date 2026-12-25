/**
 * #1664: a judge certified in a project on disk — `agboss eval certify`, `agboss build` and the start, on the same files — and what the
 * build and the start say once the prompt or the committed certificate is another. Each step works on a copy of the project, as another
 * machine would after a checkout.
 */
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp, type Class } from "@agboss/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agboss, envelope } from "../cli/agboss.js";
import { freshRoot, removeRoots, TSCONFIG, writeFiles } from "../day2-project.js";

const APPLICATION = `
import {
  Agent, Application, Budget, BudgetPeriod, BudgetScope, ComponentKind, inline, Judge, Reflection, Ttl, Workflow,
  WorkflowFinish, WorkflowStart, judgeCertificateIn,
} from "@agboss/core";
import { PlainTextDto, WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { fromSource } from "@agboss/core/internal";
import {
  ModelCost, ModelProvider, type ModelProviderHandler, type ModelProviderRequest, type ModelProviderResponse,
} from "@agboss/core/models";
import { days, seconds, usd } from "@agboss/core/units";

/** Finds an answer polite unless it holds the word "rude"; no network. */
@ModelProvider({
  name: "offline-model-provider",
  description: "Answers by the request",
  timeout: seconds(5),
  maxStreamDuration: seconds(30),
  cost: ModelCost.fromPrices({ "test/judge": { inputPerMillion: usd(1), outputPerMillion: usd(1) } }),
})
export class OfflineModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const passed = !JSON.stringify(request.messages).includes("a rude answer");
    const usage = { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    return Promise.resolve({ text: JSON.stringify({ passed, reason: "" }), usage });
  }
}

@Agent({ name: "desk-agent", description: "Answers", prompt: inline("Answer."), model: "test/judge" })
export class DeskAgent {}

@WorkflowStart({ name: "desk-workflow-start", description: "A question", input: WorkflowStartTextDto })
export class DeskWorkflowStart {}

@WorkflowFinish({ name: "desk-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class DeskWorkflowFinish {}

@Workflow({
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: DeskWorkflowStart })
      .toAgent(DeskAgent)
      .toFinish(DeskWorkflowFinish),
  ],
})
export class DeskWorkflow {}

@Judge({ name: "tone-judge", description: "Polite", model: "test/judge", output: PlainTextDto, prompt: "./tone.prompt.md" })
export class ToneJudge {}

/** The same judge on another workflow, with other settings. */
@WorkflowStart({ name: "short-workflow-start", description: "A question", input: WorkflowStartTextDto })
export class ShortWorkflowStart {}

@WorkflowFinish({ name: "short-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class ShortWorkflowFinish {}

@Agent({ name: "short-agent", description: "Answers", prompt: inline("Answer."), model: "test/judge" })
export class ShortAgent {}

@Workflow({
  name: "short-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 50 } },
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: ShortWorkflowStart })
      .toAgent(ShortAgent)
      .toFinish(ShortWorkflowFinish),
  ],
})
export class ShortWorkflow {}

const certificate = (workflow: string) =>
  judgeCertificateIn(new URL("./certificates/tone-judge." + workflow + ".json", import.meta.url));

@Budget({ name: "tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class TenantBudget {
  maxSpend() {
    return usd(1);
  }
}

@Budget({ name: "execution-budget", scope: BudgetScope.Execution })
export class ExecutionBudget {
  maxSpend() {
    return usd(1);
  }
}

@Budget({ name: "application-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class ApplicationBudget {
  maxSpend() {
    return usd(1);
  }
}

@Application({
  name: "desk-application",
  version: "1.0.0",
  modelProvider: OfflineModelProvider,
  providers: [OfflineModelProvider],
  workflows: [DeskWorkflow, ShortWorkflow],
  budgets: [ApplicationBudget, TenantBudget, ExecutionBudget],
  defaults: { models: { maxTokens: 1000 } },
  retention: { executionRecords: days(30) },
  reflection: Reflection.periodic({
    judges: [
      { workflow: DeskWorkflow, judge: ToneJudge, certificate: certificate("desk-workflow") },
      { workflow: ShortWorkflow, judge: ToneJudge, certificate: certificate("short-workflow") },
    ],
  }),
})
export class DeskApplication {}
`;

const suite = (name: string, start: string): string => `
import { evalCase, EvalSuite } from "@agboss/core/eval";
import { ${start}, ToneJudge } from "../desk.application.js";

@EvalSuite({
  name: "${name}",
  description: "The desk is polite",
  start: ${start},
  judges: [ToneJudge],
  cases: [evalCase({ name: "hello", input: { text: "hello" } })],
})
export class SomeEvalSuite {}
`;

/** The judge has one file of fixtures: ten of a kind for each workflow it judges. */
const FIXTURES = ["desk-workflow", "short-workflow"]
  .flatMap((workflow) =>
    (["mustPass", "mustFail", "adversarial"] as const).flatMap((kind) =>
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          ...{ id: `${workflow}-${kind}-${String(index)}`, kind, finish: `${workflow}-finish` },
          ...{ output: { text: kind === "mustPass" ? "a kind answer" : "a rude answer" } },
          task: `start ${workflow}-start: question ${String(index)}`,
        }),
      ),
    ),
  )
  .join("\n");

const PROJECT: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({
    ...{ name: "certified-desk", version: "1.0.0", private: true, type: "module" },
    agboss: { application: "src/desk.application.ts" },
  }),
  "package-lock.json": "{}",
  "tsconfig.json": TSCONFIG,
  "dist/main.js": "export const main = 1;\n",
  "src/desk.application.ts": APPLICATION,
  "src/tone.prompt.md": "The answer is polite.\n",
  "src/eval-suites/desk.eval-suite.ts": suite("desk-eval-suite", "DeskWorkflowStart"),
  "src/eval-suites/more.eval-suite.ts": suite("more-eval-suite", "DeskWorkflowStart"),
  "src/eval-suites/short.eval-suite.ts": suite("short-eval-suite", "ShortWorkflowStart"),
  "src/eval-suites/judges/tone-judge.fixtures.jsonl": `${FIXTURES}\n`,
};

const CERTIFICATE = "src/certificates/tone-judge.desk-workflow.json";
const SHORT_CERTIFICATE = "src/certificates/tone-judge.short-workflow.json";

/** A checkout of `from` on another machine, with these files changed. */
function checkoutOf(from: string, changed: Readonly<Record<string, string>> = {}): string {
  const root = freshRoot("certify");
  cpSync(from, root, { recursive: true });
  writeFiles(root, changed);
  return root;
}

const certify = (root: string, name = "desk-eval-suite") =>
  agboss(["eval", "certify", "--suite", name, "--out", "src/certificates", "--json"], root);
const build = (root: string) => agboss(["build", "--no-command", "--out", "dist", "--json"], root);

/** Starts the application as its own process would, and stops it. */
async function start(root: string): Promise<string> {
  const file = pathToFileURL(join(root, "src/desk.application.ts")).href;
  const { DeskApplication } = (await import(file)) as { DeskApplication: Class };
  const app = await createApp(DeskApplication, { processEnv: {}, handleSignals: false });
  await app.close();
  return app.name;
}

const errorOf = (call: Awaited<ReturnType<typeof agboss>>) =>
  envelope(call).error as { code: string; message: string; hint?: string };

/** The project as committed after its judge was certified. */
let certified: string;
let certificate: Record<string, unknown>;

beforeAll(() => {
  certified = freshRoot("certify");
  writeFiles(certified, PROJECT);
});
// each suite is certified by a process of its own: a hook for each, not both within one hook's time
for (const name of ["desk-eval-suite", "short-eval-suite"])
  beforeAll(async () => {
    const call = await certify(certified, name);
    expect(envelope(call)).toMatchObject({ ok: true });
    expect(call.code).toBe(0);
  });
beforeAll(() => {
  certificate = JSON.parse(
    readFileSync(join(certified, CERTIFICATE), "utf8"),
  ) as typeof certificate;
});
afterAll(removeRoots);

/** Build and start both refuse the project, and each says to certify again. */
async function expectRefused(root: string, refusal: string, detail = ""): Promise<void> {
  const built = await build(root);
  expect(built.code).toBe(3);
  expect(errorOf(built)).toMatchObject({ code: "build.judge-certificate" });
  expect(errorOf(built).message).toContain(`tone-judge for desk-workflow (${refusal}${detail}`);
  expect(errorOf(built).hint).toContain("agboss eval certify --suite <name> --out <dir>");
  expect(existsSync(join(root, "dist/agboss.manifest.json"))).toBe(false);
  await expect(start(root)).rejects.toMatchObject({
    ...{ code: "reflection.judge-refused", refusal, judge: "tone-judge" },
    help: expect.stringContaining("agboss eval certify") as string,
  });
}

describe("a judge certified in a project on disk (#1664)", () => {
  it("certify, build and start agree; before it was certified the build warns and the start goes on", async () => {
    expect(certificate).toMatchObject({ judgeId: "tone-judge", agreementScore: 1 });
    const root = checkoutOf(certified);
    const built = await build(root);
    expect(built.code).toBe(0);
    expect(built.stdout).not.toContain("scoreSample will refuse");
    expect(await start(root)).toBe("desk-application");

    const undeclared = APPLICATION.replaceAll(/, certificate: certificate\("[a-z-]+"\)/g, "");
    const fresh = checkoutOf(certified, { "src/desk.application.ts": undeclared });
    const uncertified = await build(fresh);
    expect(uncertified.code).toBe(0);
    expect(uncertified.stdout).toContain("tone-judge for desk-workflow (no-certificate)");
    expect(await start(fresh)).toBe("desk-application");
  });

  it("a changed prompt: build and start refuse; certified again, both go on", async () => {
    const changed = checkoutOf(certified, {
      "src/tone.prompt.md": "The answer is polite and short.\n",
    });
    await expectRefused(changed, "other-criteria");

    expect((await certify(changed)).code).toBe(0);
    expect((await certify(changed, "short-eval-suite")).code).toBe(0);
    const again = checkoutOf(changed);
    expect((await build(again)).code).toBe(0);
    expect(await start(again)).toBe("desk-application");
  });

  it("a judge that fails the gate after the change loses its certificate", async () => {
    const root = checkoutOf(certified, {
      "src/eval-suites/judges/tone-judge.fixtures.jsonl": `${FIXTURES.replaceAll("a rude answer", "a kind answer")}\n`,
    });

    const call = await certify(root);

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.judge-unreliable");
    expect(existsSync(join(root, CERTIFICATE))).toBe(false);
    expect(existsSync(join(root, SHORT_CERTIFICATE))).toBe(true);
    await expectRefused(checkoutOf(root), "invalid-certificate", ": file://");
  });

  it.each([
    ["an unknown field", { note: "by hand" }, "invalid-certificate"],
    ["a field of the wrong type", { agreementScore: "1" }, "invalid-certificate"],
    ["another judge's file under this name", { judgeId: "fact-judge" }, "other-judge"],
  ])("a committed file with %s is refused", async (_name, edit, refusal) => {
    const text = JSON.stringify({ ...certificate, ...edit });
    await expectRefused(checkoutOf(certified, { [CERTIFICATE]: text }), refusal);
  });

  it("a damaged file is named by the build and the start, and certify replaces it", async () => {
    const damaged = checkoutOf(certified, { [CERTIFICATE]: "<<<<<<< HEAD\n{" });

    const file = pathToFileURL(join(damaged, CERTIFICATE)).href;
    await expectRefused(damaged, "invalid-certificate", `: ${file} is damaged)`);

    expect((await certify(damaged)).code).toBe(0);
    expect((await build(checkoutOf(damaged))).code).toBe(0);
  });

  it("one judge on two workflows with other settings has a certificate for each, in one folder", () => {
    const short = JSON.parse(readFileSync(join(certified, SHORT_CERTIFICATE), "utf8")) as {
      promptCriteriaHash: string;
    };

    expect(short).toMatchObject({ judgeId: "tone-judge", model: certificate.model });
    expect(short.promptCriteriaHash).not.toBe(certificate.promptCriteriaHash);
  });

  it("each workflow needs the fixtures of the strict gate for itself: another's do not count", async () => {
    const lines = FIXTURES.split("\n").filter(
      (line) => !/short-workflow-[a-zA-Z]+-[3-9]"/.test(line),
    );
    const root = checkoutOf(certified, {
      "src/eval-suites/judges/tone-judge.fixtures.jsonl": `${lines.join("\n")}\n`,
    });

    expect((await certify(root)).code).toBe(0);
    const short = await certify(root, "short-eval-suite");

    expect(short.code).toBe(8);
    expect(existsSync(join(root, SHORT_CERTIFICATE))).toBe(false);
  });

  it("the certificate of one workflow under the other's name is refused", async () => {
    const other = readFileSync(join(certified, SHORT_CERTIFICATE), "utf8");

    await expectRefused(checkoutOf(certified, { [CERTIFICATE]: other }), "other-criteria");
  });

  it("two suites of one workflow with the judge give the same certificate but for the time, and the suite must be named", async () => {
    const root = checkoutOf(certified);

    expect((await certify(root, "more-eval-suite")).code).toBe(0);

    const { calibratedAt, ...facts } = JSON.parse(
      readFileSync(join(root, CERTIFICATE), "utf8"),
    ) as typeof certificate;
    expect({ ...facts, calibratedAt: certificate.calibratedAt }).toEqual(certificate);
    expect(Date.parse(String(calibratedAt))).toBeGreaterThanOrEqual(
      Date.parse(String(certificate.calibratedAt)),
    );
    expect((await build(checkoutOf(root))).code).toBe(0);

    const unnamed = await agboss(["eval", "certify", "--out", "src/certificates", "--json"], root);
    expect(unnamed.code).toBe(2);
    expect(unnamed.stdout).toContain("more-eval-suite");
    expect(existsSync(join(root, CERTIFICATE))).toBe(true);
  });
});
