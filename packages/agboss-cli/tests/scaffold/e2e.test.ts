/**
 * #93 AC1 / AC2: a generated project compiles, passes its own tests and the framework's lint rules, and
 * its workflow assembles — right after `create` and after each `generate`. Generated inside the monorepo
 * (its installed dependencies); a real `npm install` is the manual check M1.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readJudgeFixtures } from "@agboss/core/eval";
import { applicationOf } from "@agboss/core/internal";
import { afterAll, describe, expect, it } from "vitest";
import { checkApplicationModels } from "../../src/cli/check-models.js";
import { KIMI_ENTRY, providerStub } from "../../../agboss/tests/models/stub.js";
import { specFromFlags } from "../../src/scaffold/flags.js";
import { FINISH_ROUTE_TEXT } from "../../src/scaffold/flow-files.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { linkProjectSkills } from "../../src/scaffold/skills-files.js";
import { applyChanges } from "../../src/scaffold/write.js";
import {
  expectStaticChecks,
  agbossIn,
  lintOf,
  shellOf,
  sourceFiles,
  startedOf,
  vitestOf,
} from "./project-checks.js";

const tmp = new URL("../../.scaffold-tmp", import.meta.url).pathname;
const project = join(tmp, `desk-${String(process.pid)}`);

/** tsc, the framework's ESLint rules, prettier, the project's own tests, `agboss describe` of its application. */
async function check(withGate = true): Promise<string> {
  // `agboss check` writes the generated types the project compiles against (#272 S7); the
  // application is package.json's (#268 AC1)
  const checked = await agbossIn(project, ["check"]);
  expect(checked.ok, checked.out).toBe(true);
  await expectStaticChecks(project, ["src"]);
  // #388 AC1: the project's own `npm run lint` passes, on its generated config
  const lint = await lintOf(project);
  expect(lint.ok, lint.out).toBe(true);
  const tests = await vitestOf(project);
  expect(tests.ok, tests.out).toBe(true);
  // #997: the project gate — every component has a test that asserts something, and `npm test` passes
  if (withGate) {
    const gate = await agbossIn(project, ["gate", "run", "pull-request"]);
    expect(gate.ok, gate.out).toBe(true);
  }
  const describeOut = await agbossIn(project, ["describe"]);
  expect(describeOut.ok, describeOut.out).toBe(true);
  return describeOut.out;
}

/** How `agboss describe` prints the generated flow with these agents, one call per line. */
const FLOW_OF = (agents: readonly string[]): string =>
  [
    "  onStart(TextWorkflowStart)",
    "    .toRouter(MainRouter)",
    agents
      .map((agent) => `    .onRoute(toAgent(${agent})\n      .toFinish(TextWorkflowFinish))`)
      .join("\n"),
  ].join("\n");

const scripts = (): Record<string, string> =>
  (
    JSON.parse(readFileSync(join(project, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

// one project, made by the first test and changed by the later ones; each has its own time, a slow runner needs 1.6 times the usual
describe("agboss create / agboss generate end to end", () => {
  it("AC1: create → a project that compiles, passes its tests and lint, and whose workflow assembles", async () => {
    mkdirSync(tmp, { recursive: true });
    const spec = specFromFlags("desk", {
      yes: true,
      agents: "triage-agent:Sorts requests,answerer-agent:Answers questions",
      tools: "answerer-agent:search-orders-tool",
      mcp: `filesystem:${tmp}`,
      rag: "notes",
    }) as WorkflowSpec;
    await applyChanges(project, { create: planProject(spec), modify: [] });
    const linkWarnings = linkProjectSkills(project); // what `agboss create` does after writing

    const out = await check();

    // #305 AC3: the coding agents' files; the skills create wrote are current for agboss check
    for (const file of [
      "AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/agboss/SKILL.md",
      ".agents/skills/agboss-evolve/SKILL.md",
      ".agents/skills/agboss-pipeline/SKILL.md",
    ])
      expect(existsSync(join(project, file)), file).toBe(true);
    // #983 AC1: fresh project: one copy, the Claude link resolves to it
    expect(linkWarnings).toEqual([]);
    for (const skill of ["agboss", "agboss-evolve", "agboss-pipeline"]) {
      expect(lstatSync(join(project, ".claude/skills", skill)).isSymbolicLink(), skill).toBe(true);
      expect(
        new Set(
          [`.agents/skills/${skill}/SKILL.md`, `.claude/skills/${skill}/SKILL.md`].map((file) =>
            realpathSync(join(project, file)),
          ),
        ).size,
        skill,
      ).toBe(1);
    }
    expect((await agbossIn(project, ["check"])).out).not.toContain("skills:");
    expect(out).toContain("desk-workflow 0.1.0");
    // #272: the generated workflow is one path — start → main router → an agent → the finish
    expect(out).toContain(FLOW_OF(["TriageAgent", "AnswererAgent"]));
    expect(out).toContain(
      "  maxSteps 9 (default: (agents + routers + actions + external tasks) × 3) · steps 2–2",
    );
    // create wires the MCP server and the knowledge base into the first agent
    expect(out).toMatch(
      /triage-agent .*\n\s+Sorts requests\n\s+limits: .*\n\s+rag: desk-notes-rag \(k 3, shared\)/,
    );
    expect(out).toContain("· search-orders-tool (local)");
    expect(out).toContain("read-desk-files-tool");
    // #107 AC2: files named by kind, the prompt next to its agent (no prompt parameter)
    for (const file of [
      "src/agents/answerer/answerer.agent.ts",
      "src/agents/answerer/answerer.prompt.md",
      "src/tools/search-orders.tool.ts",
      "tests/tools/search-orders.tool.test.ts",
      "src/dto/search-orders-query.dto.ts",
      "src/dto/search-orders-result.dto.ts",
      "src/dto/file-read.dto.ts",
      "src/dto/file-content.dto.ts",
      "src/mcp/desk-files.mcp-server.ts",
      "src/mcp/read-desk-files.mcp-tool.ts",
      "src/rag/desk-notes.rag.ts",
      "src/workflows/desk/text.workflow-start.ts",
      "src/workflows/desk/text.workflow-finish.ts",
    ]) {
      expect(existsSync(join(project, file)), file).toBe(true);
    }
    // #141 AC6: the start and the finish of a new workflow are TextWorkflowStart / TextWorkflowFinish
    const desk = (file: string): string => readFileSync(join(project, "src", file), "utf8");
    expect(desk("workflows/desk/text.workflow-start.ts")).toContain(
      "export class TextWorkflowStart {}",
    );
    expect(desk("workflows/desk/text.workflow-finish.ts")).toContain(
      "export class TextWorkflowFinish {}",
    );
    // #142: the main router of a new workflow is on the star's cycle, so it declares maxVisits
    expect(desk("routers/main/main.router.ts")).toContain("maxVisits: 3,");
    // its Jev model is served by the project's decisions provider, named explicitly
    expect(desk("routers/main/main.router.ts")).toContain("modelProvider: DecisionsModelProvider,");
    expect(readFileSync(join(project, "src/agents/answerer/answerer.agent.ts"), "utf8")).toContain(
      'prompt: "./answerer.prompt.md"',
    );
    // #268 AC1: the application's path is set once in package.json; the scripts name no path
    expect(JSON.parse(readFileSync(join(project, "package.json"), "utf8"))).toMatchObject({
      agboss: { application: "src/desk.application.ts" },
    });
    // #268 AC2: a run script names its start by its full name — it keeps working as workflows are added
    expect(scripts().chat).toBe("agboss chat --start desk-text-workflow-start");
    expect(scripts().run).toBe("agboss run --start desk-text-workflow-start");
    expect(scripts().types).toBe("agboss check");
    expect(scripts().lint).toBe("eslint .");
    expect(scripts()["rag:index"]).toBe("agboss rag index");
    // #135 AC12: the workflow test on testWith runs offline in the unit project; empty projects pass
    const unit = await vitestOf(project, ["--project", "unit"]);
    expect(unit.ok, unit.out).toBe(true);
    expect(unit.out).toContain("desk.workflow.test.ts");
    expect((await vitestOf(project, ["--project", "integration"])).ok).toBe(true);
    expect((await vitestOf(project, ["--project", "suites"])).ok).toBe(true);
    expect(scripts().test).toBe("vitest run --project unit --project integration");
  }, 240_000);

  it("#998: the check and the gate say nothing on the fresh project, and need no .env", async () => {
    // #998: the language and the gate say nothing on a fresh project — no in-memory ledger, no warning, but that its
    // models are aliases (#1461): a pull request is warned, and only the project can pin or allow them
    for (const args of [["check"], ["gate", "check", "pull-request"]]) {
      const clean = await agbossIn(project, [...args, "--json"]);
      expect(clean.ok, clean.out).toBe(true);
      expect(JSON.parse(clean.stdout)).toMatchObject({ ok: true });
      const { warnings = [] } = JSON.parse(clean.stdout) as { warnings?: string[] };
      expect(
        warnings.filter((one) => !one.startsWith("[model.unpinned-alias] ")),
        clean.out,
      ).toEqual([]);
    }
    // #998: a fresh clone and the CI workflow have no .env (it is git-ignored): the check and the gate need none
    const env = join(project, ".env");
    const kept = readFileSync(env, "utf8");
    rmSync(env);
    for (const args of [["check"], ["gate", "run", "pull-request"]]) {
      const cloned = await agbossIn(project, args);
      expect(cloned.ok, cloned.out).toBe(true);
    }
    writeFileSync(env, kept, { mode: 0o600 });
  }, 240_000);

  it("#998: the fresh project builds, and the compiled application starts on its SQLite file", async () => {
    // #998: `npm run build` compiles src/ into dist/ with the prompt files beside their agents
    const build = await shellOf(project, scripts().build ?? "");
    expect(build.ok, build.out).toBe(true);
    for (const file of [
      "desk.application.js",
      "agents/answerer/answerer.agent.js",
      "agents/answerer/answerer.prompt.md",
    ])
      expect(existsSync(join(project, "dist", file)), file).toBe(true);
    expect(sourceFiles(project, ["dist"]).filter((file) => file.endsWith(".ts"))).toEqual([]);
    // #998: the compiled application starts on its SQLite file: no store of it is in memory
    const started = await startedOf(project);
    expect(started.ok, started.out).toBe(true);
    expect(started.out).not.toContain("in-memory");
    expect(existsSync(join(project, ".agboss/desk.sqlite"))).toBe(true);
    // `check --models` on a fresh project, against a listing of chat models only (offline): the
    // router's Jev model is the decisions provider's, no chat provider is asked for it
    const { DeskApplication } = (await import(join(project, "src/desk.application.ts"))) as {
      DeskApplication: abstract new () => unknown;
    };
    const models = await checkApplicationModels(
      await applicationOf(DeskApplication),
      {},
      providerStub([], [KIMI_ENTRY]).fetch,
    );
    expect(models.lines.join("\n")).not.toContain("model.unknown-model");
    expect(models.exitCode).toBe(0);
  }, 240_000);

  it("AC2: generate agent, router, tool, mcp, rag and workflow — each wired, the project still compiles and passes", async () => {
    const workflow = "desk-workflow";
    for (const plan of [
      () =>
        planGenerate(
          "agent",
          "billing-agent",
          { workflow, description: "Handles invoices" },
          project,
        ),
      () => planGenerate("tool", "refund-tool", { workflow, agent: "billing-agent" }, project),
      () =>
        planGenerate(
          "mcp",
          "tickets",
          { workflow, command: "tickets-mcp", tool: "search", agent: "billing-agent" },
          project,
        ),
      () =>
        planGenerate(
          "rag",
          "policies-rag",
          { workflow, folder: "policies", agent: "billing-agent" },
          project,
        ),
      () => planGenerate("router", "escalation-router", { workflow }, project),
      () => planGenerate("workflow", "onboarding-workflow", {}, project),
      // #1664: the workflow that reads the application's own hotspots
      () => planGenerate("workflow", "ops-reflect-workflow", { template: "reflection" }, project),
      // #998: the components written beside a workflow, each with its draft test
      () => planGenerate("action", "close-order-action", { workflow }, project),
      () => planGenerate("service", "order-book-service", { workflow }, project),
      () => planGenerate("guardrail", "no-promises-guardrail", { workflow }, project),
      () => planGenerate("pii-policy", "order-id-pii-policy", { workflow }, project),
      () => planGenerate("judge", "polite-judge", { workflow }, project),
      () => planGenerate("eval-suite", "desk-eval-suite", { workflow }, project),
    ]) {
      await applyChanges(project, await plan());
    }

    // #998: a judge comes with drafts of its fixtures, each a fixture as the gate reads one — and nothing signed
    const judges = join(project, "src/eval-suites/judges");
    const drafts = readJudgeFixtures(
      readFileSync(join(judges, "polite-judge.fixture-drafts.jsonl"), "utf8"),
    );
    expect(drafts).toMatchObject({
      kind: "read",
      fixtures: [
        { kind: "mustPass", finish: "desk-text-workflow-finish" },
        { kind: "mustFail" },
        { kind: "adversarial" },
      ],
    });
    expect(existsSync(join(judges, "polite-judge.fixtures.jsonl"))).toBe(false);

    // #998: what `generate` writes is compiled, linted and run — and drafted: its tests are todos, which
    // the project gate counts as no test until they assert something (#997)
    const out = await check(false);
    const gate = await agbossIn(project, ["gate", "check", "pull-request"]);
    expect(gate.ok, gate.out).toBe(false);
    expect(gate.out).toContain("test.incomplete BillingAgent");
    expect(gate.out).toContain("test.incomplete TicketsSearchTool");
    // the components generated beside the workflow are not in its flow, so the application does not reach them yet
    expect(gate.out).not.toContain("CloseOrderAction");
    // an eval suite is a declaration: no unit test is asked for it
    expect(gate.out).not.toContain("DeskEvalSuite");
    expect(gate.out).not.toContain("test.missing");
    // `generate test --missing` has nothing to add: every draft is written
    const missing = await agbossIn(project, ["generate", "test", "--missing", "--json"]);
    expect(missing.ok, missing.out).toBe(true);
    expect((JSON.parse(missing.stdout) as { created?: string[] }).created ?? []).toEqual([]);

    expect(out).toMatch(/billing-agent .*\n\s+Handles invoices/);
    // a new agent joins the router's choice — a route in the main router and an .onRoute(…) in the flow
    expect(out).toContain(FLOW_OF(["TriageAgent", "AnswererAgent", "BillingAgent"]));
    expect(readFileSync(join(project, "src/routers/main/main.router.ts"), "utf8")).toContain(
      '{ prompt: "Handles invoices", target: BillingAgent }',
    );
    // #142 AC3: `agboss g router` writes maxVisits: 1, and the workflow still assembles (check above)
    expect(
      readFileSync(join(project, "src/routers/escalation/escalation.router.ts"), "utf8"),
    ).toContain("maxVisits: 1,");
    expect(out).toContain("rag: policies-rag (k 3, shared)");
    expect(out).toContain("· refund-tool (local)");
    expect(out).toContain("tickets-search-tool");
    // #141 AC3: a text-only MCP server tool replies with PlainTextDto
    expect(readFileSync(join(project, "src/mcp/tickets.mcp-server.ts"), "utf8")).toContain(
      "output: PlainTextDto",
    );
    // #268 AC8: the new workflow is one more of the application, its files next to the first's
    expect(out).toContain("onboarding-workflow 0.1.0");
    expect(out).toContain("ops-reflect-workflow 0.1.0");
    expect(readFileSync(join(project, "src/desk.application.ts"), "utf8")).toContain(
      "workflows: [DeskWorkflow, OnboardingWorkflow, OpsReflectWorkflow]",
    );
    expect(
      existsSync(join(project, "tests/workflows/onboarding/onboarding.workflow.test.ts")),
    ).toBe(true);
    expect(scripts()["chat:onboarding"]).toBe("agboss chat --start onboarding-text-workflow-start");
  }, 240_000);

  it("AC2: rerunning generators with --force regenerates files and doubles no wiring", async () => {
    const workflow = "desk-workflow";
    const module = "src/workflows/desk/desk.workflow.ts";
    const read = (path: string): string => readFileSync(join(project, path), "utf8");
    const before = [module, "src/routers/main/main.router.ts"].map(read);

    for (const [kind, name, options] of [
      ["agent", "billing-agent", { workflow, description: "Handles invoices, again" }],
      ["tool", "refund-tool", { workflow, agent: "billing-agent" }],
      ["rag", "policies-rag", { workflow, folder: "policies", agent: "billing-agent" }],
    ] as const) {
      const plan = await planGenerate(kind, name, options, project);
      await expect(applyChanges(project, plan)).rejects.toThrow("Nothing was written");
      await applyChanges(project, plan, { force: true });
    }

    expect([module, "src/routers/main/main.router.ts"].map(read)).toEqual(before);
    expect(read("src/routers/escalation/escalation.router.ts")).toContain(FINISH_ROUTE_TEXT);
    await check(false);
  }, 240_000);
});
