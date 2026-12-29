import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { applicationFiles, applicationPathOf } from "./application-files.js";
import { fullNameOf, namesOf, type Names } from "./names.js";
import { render, type WorkflowSpec } from "./plan.js";
import { codingAgentFiles } from "./skills-files.js";
import { DEFAULT_TEST_PATTERNS, placeTestsWithPatterns } from "./test-location.js";
import { planWorkflow } from "./workflow-files.js";
import type { FileToWrite } from "./write.js";

interface PackageJson {
  readonly version: string;
  readonly dependencies: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

/**
 * This CLI's own package.json: the versions a generated project depends on — `agboss` (the
 * exact version the CLI is built on), the CLI itself for the `agboss` scripts, zod and TypeScript.
 */
const cli = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as PackageJson;

export const FILESYSTEM_SERVER_PACKAGE = "@modelcontextprotocol/server-filesystem";
export const filesystemServerVersion = (): string =>
  cli.devDependencies?.[FILESYSTEM_SERVER_PACKAGE] ?? "latest";

/** The text start of a workflow, by its full name: `desk-text-workflow-start` (#268 AC2). */
export const textStartOf = (workflow: Names): string => `${workflow.kebab}-text-workflow-start`;

/**
 * The scripts that run one workflow of the application (#268 AC2): by its start's full name, so
 * they keep working when the application gets more workflows — `chat` / `run` for the project's
 * first, `chat:<name>` / `run:<name>` for each one `generate workflow` adds.
 */
export function workflowScripts(workflow: Names, suffix = ""): Record<string, string> {
  const start = `--start ${textStartOf(workflow)}`;
  return { [`chat${suffix}`]: `agboss chat ${start}`, [`run${suffix}`]: `agboss run ${start}` };
}

/** The scripts of the whole application: its application path comes from package.json (#268 AC1). */
const APPLICATION_SCRIPTS: Readonly<Record<string, string>> = {
  describe: "agboss describe",
  "rag:index": "agboss rag index",
  // writes .agboss/types.d.ts: the generated types the flow compiles against (#272) — no model
  // key needed: without --models the check reads the assembly, not the secrets (#266)
  types: "agboss check",
};

/**
 * The project's `defineEnv` (`src/config/app.env.ts`) and its `test` profile (`src/config/`, next to the
 * application file: tests run on it, #1324b); the storage its SQLite path and PII secret go to (#998); and
 * the service that reads it through `deps: [appEnv]` — the project's tools use it — with its test.
 */
function environmentFiles(project: Names): FileToWrite[] {
  // the service's test runs on the application as testWith builds it (#891): on its test profile
  const variables = {
    kebab: project.kebab,
    pascal: project.pascal,
    application: `${project.pascal}Application`,
    applicationFrom: `../../${applicationPathOf(project).replace(/\.ts$/u, ".js")}`,
  };
  const file = (path: string, template: string): FileToWrite => ({
    path,
    content: render(`project/${template}.tmpl`, variables),
  });
  return [
    file("src/config/app.env.ts", "app.env.ts"),
    file("src/config/test.config.ts", "test.config.ts"),
    file(`src/storages/${project.kebab}.database-storage.ts`, "database-storage.ts"),
    file("src/services/api.service.ts", "api.service.ts"),
    file("tests/services/api.service.test.ts", "api.service.test.ts"),
  ];
}

/**
 * `.env.example` with no secret in it (committed), and the git-ignored `.env` with a random PII secret of the
 * project's own (#998): a token key two projects share could be reversed in one from the other.
 */
const envFiles = (): FileToWrite[] => {
  const file = (path: string, piiSecret: string): FileToWrite => ({
    path,
    content: render("project/env.example.tmpl", { piiSecret }),
  });
  const own = file(".env", randomBytes(32).toString("hex"));
  // only the person who created the project reads it; a file that is there holds the secret of stored tokens
  return [file(".env.example", ""), { ...own, mode: 0o600, isOwn: true }];
};

const jsonLines = (entries: Readonly<Record<string, string>>, indent: string): string[] =>
  Object.entries(entries).map(([k, v]) => `${indent}"${k}": "${v}"`);

/** The project's package.json: its application's path, its scripts, its dependencies. */
function packageJsonOf(spec: WorkflowSpec, project: Names, workflow: Names): FileToWrite {
  const scripts = { ...workflowScripts(workflow), ...APPLICATION_SCRIPTS };
  const dependencies = {
    "@agboss/core": `^${cli.dependencies["@agboss/core"] ?? cli.version}`,
    zod: cli.dependencies.zod ?? "latest",
    ...(spec.mcp.kind === "filesystem"
      ? { [FILESYSTEM_SERVER_PACKAGE]: filesystemServerVersion() }
      : {}),
  };
  const variables = {
    kebab: project.kebab,
    application: applicationPathOf(project),
    scripts: jsonLines(scripts, "    ").join(",\n") + ",",
    dependencies: jsonLines(dependencies, "    ").join(",\n"),
    cliVersion: `^${cli.version}`,
    typescriptVersion: cli.dependencies.typescript ?? "latest",
  };
  return { path: "package.json", content: render("project/package.json.tmpl", variables) };
}

/**
 * `agboss create <project>` (#268 AC8): a standalone project — its application
 * (`src/<project>.application.ts`, its path in package.json), the application's environment and test profile,
 * budgets, model provider and guardrail, and its first workflow `<project>-workflow` in
 * `src/<project>/`, with its tests.
 */
export function planProject(spec: WorkflowSpec): FileToWrite[] {
  const workflow = fullNameOf(spec.name, "workflow");
  const project = namesOf(workflow.kebab);
  const variables = { kebab: project.kebab, title: project.title };
  const files: FileToWrite[] = [
    packageJsonOf(spec, project, workflow),
    { path: "tsconfig.json", content: render("project/tsconfig.json.tmpl", {}) },
    // `npm run build`: src/ → dist/, what `agboss build` writes the manifest of (gates.yaml)
    { path: "tsconfig.build.json", content: render("project/tsconfig.build.json.tmpl", {}) },
    { path: "vitest.config.ts", content: render("project/vitest.config.ts.tmpl", {}) },
    // `npm run lint` (#388): typescript-eslint and the AGBoss rules (`@agboss/core/eslint`)
    { path: "eslint.config.js", content: render("project/eslint.config.js.tmpl", {}) },
    { path: "gates.yaml", content: render("project/gates.yaml.tmpl", {}) },
    // the pull request's gate runs from a trusted checkout of the base branch; the pull request is data (#1467, ADR-0038)
    {
      path: ".github/workflows/agboss-gate.yml",
      content: render("project/agboss-gate.yml.tmpl", {}),
    },
    ...envFiles(),
    { path: ".gitignore", content: render("project/gitignore.tmpl", {}) },
    { path: "README.md", content: render("project/README.md.tmpl", variables) },
    ...codingAgentFiles(project),
    ...environmentFiles(project),
    ...applicationFiles(project),
    ...planWorkflow(spec, {
      dir: `src/workflows/${project.kebab}`,
      srcDir: "src",
      routerName: "main",
      application: { className: `${project.pascal}Application`, path: applicationPathOf(project) },
      service: "src/services/api.service.ts",
      decisionsProvider: {
        className: "DecisionsModelProvider",
        path: "src/model-providers/openrouter.model-provider.ts",
      },
    }),
  ];
  return placeTestsWithPatterns(DEFAULT_TEST_PATTERNS, files);
}
