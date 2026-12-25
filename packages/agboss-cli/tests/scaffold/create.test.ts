/**
 * #268 AC8: `agboss create <project>` makes an application and its first workflow — the application
 * at `src/<project>.application.ts` (its path in package.json), its environments, budgets, model
 * provider and guardrail beside it, the workflow `<project>-workflow` in `src/<project>/` — and the
 * code follows the conventions (#280). The end-to-end checks (tsc, lint, tests) are e2e.test.ts's.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { specFromFlags } from "../../src/scaffold/flags.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { DEFAULT_TEST_PATTERNS, testPatterns } from "../../src/scaffold/test-location.js";
import { agbossFiles } from "../skills/agboss-skill.js";

const files = planProject(
  specFromFlags("desk", {
    yes: true,
    agents: "answerer-agent:Answers questions",
    tools: "answerer-agent:search-orders-tool",
  }) as WorkflowSpec,
);
const content = (path: string): string => files.find((file) => file.path === path)?.content ?? "";

describe("#268 AC8: agboss create", () => {
  it("an application and its first workflow, the application's path in package.json", () => {
    expect(files.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "src/desk.application.ts",
        "src/budgets/application-daily.budget.ts",
        "src/budgets/tenant-daily.budget.ts",
        "src/budgets/execution.budget.ts",
        "src/config/app.env.ts",
        "src/config/test.config.ts",
        "src/guardrails/prompt-injection/prompt-injection.guardrail.ts",
        "src/model-providers/openrouter.model-provider.ts",
        "src/services/api.service.ts",
        "src/workflows/desk/desk.workflow.ts",
        "src/workflows/desk/text.workflow-start.ts",
        "src/workflows/desk/text.workflow-finish.ts",
        "tests/workflows/desk/desk.workflow.test.ts",
        "src/agents/answerer/answerer.agent.ts",
        "src/tools/search-orders.tool.ts",
        "tests/tools/search-orders.tool.test.ts",
        "src/dto/search-orders-query.dto.ts",
        "src/dto/search-orders-result.dto.ts",
      ]),
    );
    expect(JSON.parse(content("package.json"))).toMatchObject({
      agboss: { application: "src/desk.application.ts" },
    });
    expect(content("src/desk.application.ts")).toContain('name: "desk-application",');
    expect(content("src/desk.application.ts")).toContain("workflows: [DeskWorkflow],");
    expect(content("src/workflows/desk/desk.workflow.ts")).toContain('name: "desk-workflow",');
    expect(content("src/agents/answerer/answerer.agent.ts")).toContain('name: "answerer-agent",');
  });

  it("#305 AC3: AGENTS.md with the routing table, a one-line CLAUDE.md, the skills with their manifest and header", () => {
    const paths = files.map((file) => file.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        "CLAUDE.md",
        ".agents/skills/agboss/SKILL.md",
        ".agents/skills/agboss/.agboss-skills.json",
        ".agents/skills/agboss-evolve/SKILL.md",
        ".agents/skills/agboss-evolve/.agboss-skills.json",
        ".agents/skills/agboss-pipeline/SKILL.md",
        ".agents/skills/agboss-pipeline/.agboss-skills.json",
        ".agents/skills/agboss/references/01-composition-and-architecture.md",
        ".agents/skills/agboss/references/12-end-to-end-recipes.md",
      ]),
    );
    // every file of the skill but SKILL.md is a reference
    expect(
      paths.filter((path) => path.startsWith(".agents/skills/agboss/references/")),
    ).toHaveLength(agbossFiles().length - 1);
    expect(content("CLAUDE.md")).toBe("@AGENTS.md\n");
    expect(content("AGENTS.md")).toContain("# Desk — instructions for coding agents");
    expect(content("AGENTS.md")).toContain("application (`src/desk.application.ts`)");
    expect(content("AGENTS.md")).toContain(
      "`.agents/skills/agboss/references/11-cli-studio-and-error-catalog.md`",
    );
    expect(content("AGENTS.md")).toMatch(/## Project rules\n$/);
    const manifest = JSON.parse(content(".agents/skills/agboss/.agboss-skills.json")) as {
      version: string;
      files: Record<string, string>;
    };
    expect(Object.keys(manifest.files)).toHaveLength(agbossFiles().length);
    expect(content(".agents/skills/agboss/SKILL.md")).toContain(
      `<!-- agboss-skills-version: ${manifest.version} — managed by \`agboss check\``,
    );
    expect(files.find((file) => file.path === ".agents/skills/agboss/SKILL.md")?.isVerbatim).toBe(
      true,
    );
    // #983: the folder is committed, only the link is ignored — no trailing slash, git does not take a link for a folder
    const ignored = content(".gitignore").split("\n");
    expect(ignored).toContain(".claude/skills/agboss");
    expect(ignored).not.toContain(".claude/skills/agboss/");
    expect(ignored).not.toContain(".agents/skills/agboss/");
    expect(ignored).toContain(".agents/.agboss-skills-*");
  });

  it("#983 AC1: AGENTS.md names .agents/skills/agboss and says Claude Code reads it through the link; no path of the old folder is left", () => {
    expect(content("AGENTS.md")).toContain("Claude Code reads each skill through its");
    expect(content("AGENTS.md")).toContain("`.claude/skills/<name>` link");
    expect(content("AGENTS.md")).not.toContain(".claude/skills/agboss/references");
    expect(content("eslint.config.js")).toContain(".agents/skills/agboss/SKILL.md");
    expect(content(".graphifyignore").split("\n")).toEqual(
      expect.arrayContaining([".agents/skills/agboss/", ".claude/skills/agboss/"]),
    );
  });

  it("#983 AC1: .gitattributes keeps the committed skills LF, so a CRLF checkout is no edit", () => {
    expect(content(".gitattributes")).toContain(".agents/skills/agboss*/** text eol=lf");
  });

  it("the code conventions (#280): explicit return types, fields named after their type, the contexts through deps", () => {
    const tool = content("src/tools/search-orders.tool.ts");
    expect(tool).toContain('name: "search-orders-tool",');
    expect(tool).not.toContain("implements ToolHandler");
    expect(tool).toContain("deps: [ExecutionContext, ApiService],");
    expect(tool).toContain("private readonly executionContext: ExecutionContext,");
    expect(tool).toContain("private readonly apiService: ApiService,");
    expect(tool).toContain('import { ApiService } from "../services/api.service.js";');
    expect(tool).toContain("execute({ query }: SearchOrdersQueryDto): SearchOrdersResultDto {");
    const service = content("src/services/api.service.ts");
    expect(service).toContain('@Injectable({ deps: [appEnv], effect: "pure" })');
    expect(service).toContain("constructor(private readonly config: InferEnv<typeof appEnv>) {}");
    expect(service).toContain("url(path: string): string {");
    expect(content("src/budgets/execution.budget.ts")).toContain(
      "export class ExecutionBudget implements BudgetHandler {",
    );
    expect(content("src/budgets/execution.budget.ts")).toContain("maxSpend(): Usd {");
  });
});

describe("#998: the project's storage, secret, build and gate", () => {
  it("the application names a SQLite storage with a PII secret, in memory under the test profile", () => {
    expect(content("src/desk.application.ts")).toContain("storage: DeskDatabaseStorage,");
    const storage = content("src/storages/desk.database-storage.ts");
    expect(storage).toContain("driver: SqliteDriver({ path: appEnv.sqlitePath }),");
    expect(storage).toContain('piiSecret: secret("AGBOSS_PII_SECRET"),');
    expect(content("src/config/app.env.ts")).toContain(
      'sqlitePath: env("AGBOSS_SQLITE_PATH", { default: ".agboss/desk.sqlite" }),',
    );
    expect(content("src/config/test.config.ts")).toContain('sqlitePath: ":memory:",');
  });

  it("a random secret of its own in the git-ignored .env, none in .env.example", () => {
    const secretOf = (plan: typeof files): string | undefined =>
      /^AGBOSS_PII_SECRET=(.*)$/mu.exec(plan.find((f) => f.path === ".env")?.content ?? "")?.[1];
    const other = planProject(specFromFlags("desk", { yes: true }) as WorkflowSpec);

    expect(secretOf(files)).toMatch(/^[0-9a-f]{64}$/u);
    expect(secretOf(other)).not.toBe(secretOf(files));
    expect(content(".env.example")).toMatch(/^AGBOSS_PII_SECRET=$/mu);
    expect(content(".gitignore").split("\n")).toEqual(expect.arrayContaining([".env", ".agboss"]));
  });

  it.skipIf(process.platform === "win32")(
    "the .env on the disk is the person's alone, and --force leaves one that is there as it is",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "agboss-998-"));
      const env = join(root, ".env");
      const plan = { create: files.filter(({ path }) => path.startsWith(".env")), modify: [] };
      try {
        const written = await applyChanges(root, plan);

        expect(written).toEqual([".env.example", ".env"]);
        expect(statSync(env).mode & 0o777).toBe(0o600);
        expect(statSync(join(root, ".env.example")).mode & 0o044).not.toBe(0);

        writeFileSync(env, "AGBOSS_PII_SECRET=mine\n");
        await expect(applyChanges(root, plan)).rejects.toThrow("Already exists");
        for (const options of [{ force: true }, { force: true, reset: true }])
          expect(await applyChanges(root, plan, options)).toEqual([".env.example"]);

        expect(readFileSync(env, "utf8")).toBe("AGBOSS_PII_SECRET=mine\n");
        expect(statSync(env).mode & 0o777).toBe(0o600);
      } finally {
        rmSync(root, { recursive: true });
      }
    },
  );

  it("gates.yaml is the whole Day-0 policy, and npm run build writes what its build names", () => {
    expect(parseYaml(content("gates.yaml"))).toEqual({
      language: { warnings: "error" },
      tests: { required: true, command: "npm test" },
      build: { command: "npm run build", outputDirectory: "dist" },
      skills: "warn",
      signing: { mode: "hardware" },
      gates: { "pull-request": {}, protected: {}, release: {}, schedule: {} },
    });
    const { scripts } = JSON.parse(content("package.json")) as { scripts: Record<string, string> };
    expect(scripts.build).toContain("tsc -p tsconfig.build.json");
    expect(JSON.parse(content("tsconfig.build.json"))).toMatchObject({
      extends: "./tsconfig.json",
      compilerOptions: { noEmit: false, rootDir: "src", outDir: "dist" },
    });
  });
});

describe("#480: the project comes ready for graphify", () => {
  it("#480 AC1, AC4: .graphifyignore leaves out what is generated, installed, recorded or secret; .graphifyrc; graphify-out/ git-ignored; AGENTS.md says to query the graph first", () => {
    const ignore = content(".graphifyignore").split("\n");
    expect(ignore).toEqual(
      expect.arrayContaining([
        ".agboss/",
        "dist/",
        "coverage/",
        "graphify-out/",
        "node_modules/",
        "package-lock.json",
        ".claude/skills/agboss/",
        "*.cassette.json",
        "__snapshots__/",
        ".env",
        "!.env.example",
      ]),
    );
    // graphify's rule (hooks.py): every line not blank or "#" is key=value — here none is set
    const settings = content(".graphifyrc").split("\n");
    expect(settings.length).toBeGreaterThan(1);
    expect(settings.every((line) => line.trim() === "" || line.startsWith("#"))).toBe(true);
    expect(content(".graphifyrc")).toContain("# viz_node_limit=");
    expect(content(".gitignore").split("\n")).toContain("graphify-out/");

    const agents = content("AGENTS.md");
    expect(agents).toContain("## Code graph (graphify, optional)");
    expect(agents).toContain("When `graphify-out/graph.json` exists, ask the graph before reading");
    expect(agents).toContain('`graphify affected "BillingAgent"`');
    expect(agents).toContain("`graphify install --project`");
    expect(agents).toContain("`graphify update .`");
    expect(agents.indexOf("## Code graph")).toBeLessThan(agents.indexOf("## Project rules"));
    expect(agents).toMatch(/## Project rules\n$/);
  });

  it("#480: the shipped SKILL.md queries the graph when there is one, and skips it when there is none", () => {
    const skill = content(".agents/skills/agboss/SKILL.md");
    expect(skill).toContain("## Code graph (optional)");
    expect(skill).toContain("When the project has `graphify-out/graph.json`");
    expect(skill).toContain("Without `graphify-out/`, skip this");
  });
});

describe("#497 AC1: the project's vitest config uses the AGBoss preset", () => {
  it("AC1: vitest.config.ts wraps its test options in agbossVitest(), no raw setupFiles", () => {
    const config = content("vitest.config.ts");

    expect(config).toContain('import { agbossVitest } from "@agboss/core/testing/vitest";');
    expect(config).toContain("test: agbossVitest({");
    expect(config).not.toContain("setupFiles");
  });

  it("AC1: agboss generate still reads the test patterns inside agbossVitest() (#197)", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-497-"));
    writeFileSync(join(root, "vitest.config.ts"), content("vitest.config.ts"));

    const patterns = testPatterns(root);
    rmSync(root, { recursive: true });

    expect(patterns?.include).toEqual(expect.arrayContaining([...DEFAULT_TEST_PATTERNS.include]));
    expect(patterns?.exclude).toEqual(DEFAULT_TEST_PATTERNS.exclude);
  });
});
