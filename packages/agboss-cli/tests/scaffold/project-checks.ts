/**
 * What "a generated project is green" means (#197): tsc, the framework's ESLint rules, prettier with
 * the project's config, its own vitest suite and `agboss describe` on the workflow — each run as a user
 * would, in the project folder, with the monorepo's installed tools.
 */
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

export const repo = new URL("../../../..", import.meta.url).pathname;
const bin = (path: string): string => join(repo, "node_modules", path);
const agboss = join(repo, "packages/agboss-cli/bin/agboss.js");

export interface Ran {
  readonly ok: boolean;
  readonly status: number | null;
  readonly stdout: string;
  readonly out: string;
}

/**
 * Asynchronous on purpose: a `spawnSync` of tsc / eslint / vitest holds this test worker's event loop for as
 * long as the child runs — minutes on a loaded CI runner — and vitest's worker→main RPC (`onTaskUpdate`, 60 s,
 * not configurable) times out on a worker that cannot answer: "Timeout calling onTaskUpdate", exit 1 with
 * every test green.
 */
export const run = (command: string, args: readonly string[], cwd: string): Promise<Ran> =>
  runIn(process.execPath, [command, ...args], cwd);

const runIn = (
  executable: string,
  args: readonly string[],
  cwd: string,
  variables: Readonly<Record<string, string>> = {},
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd,
      // a vitest of the generated project is one more run on a machine that already runs this one: one worker, not one per core
      env: { ...process.env, NO_COLOR: "1", VITEST_MAX_WORKERS: "1", ...variables },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      const out = Buffer.concat(stdout).toString("utf8");
      resolve({
        ok: status === 0,
        status,
        stdout: out,
        out: `${out}${Buffer.concat(stderr).toString("utf8")}`,
      });
    });
  });

export const agbossIn = (project: string, args: readonly string[]): Promise<Ran> =>
  run(agboss, args, project);

/** A script of the project's package.json as npm runs it: by the shell, the monorepo's binaries on its path. */
export const shellOf = (project: string, script: string): Promise<Ran> =>
  runIn("sh", ["-c", script], project, {
    PATH: `${join(repo, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
  });

/** The compiled application of `dist/` created and closed, on keys of the test's own. */
export const startedOf = (project: string): Promise<Ran> =>
  runIn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { createApp } from "@agboss/core";',
        'const { DeskApplication } = await import(process.cwd() + "/dist/desk.application.js");',
        "const app = await createApp(DeskApplication);",
        "await app.close();",
      ].join("\n"),
    ],
    project,
    { OPENROUTER_API_KEY: "test-key", AGBOSS_PII_SECRET: "test-pii-secret" },
  );

/** Every source file of the project (not its dependencies). */
export function sourceFiles(project: string, folders: readonly string[]): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules") return [];
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  return folders.flatMap((folder) => walk(join(project, folder)));
}

export const tscOf = (project: string): Promise<Ran> =>
  run(bin("typescript/bin/tsc"), ["--noEmit", "-p", join(project, "tsconfig.json")], project);

/** The repo's ESLint config (examples get the examples' rules), even inside ignored temp folders. */
export const eslintOf = (project: string, folders: readonly string[]): Promise<Ran> =>
  run(
    bin("eslint/bin/eslint.js"),
    ["--no-ignore", "--max-warnings", "0", ...folders.map((f) => join(project, f))],
    repo,
  );

/**
 * The project's own `npm run lint` (#388): `eslint .` in its folder, on the `eslint.config.js`
 * `agboss create` wrote — typescript-eslint and the AGBoss rules, from `@agboss/core/eslint`.
 */
export const lintOf = (project: string): Promise<Ran> =>
  run(bin("eslint/bin/eslint.js"), [".", "--max-warnings", "0"], project);

/**
 * `prettier --check` on the project's TypeScript, JSON and Markdown, ignoring no file but the
 * workflow modules: those keep one call per line in their chains, which Prettier would join (#289,
 * checked by `expectOneCallPerLine`).
 */
export function prettierOf(project: string, folders: readonly string[]): Promise<Ran> {
  const files = sourceFiles(project, folders).filter(
    (f) => /\.(ts|json|md)$/.test(f) && !f.endsWith(".workflow.ts"),
  );
  expect(files.length).toBeGreaterThan(0);
  return run(
    bin("prettier/bin/prettier.cjs"),
    ["--check", "--ignore-path", join(project, ".no-ignore"), ...files],
    repo,
  );
}

export const vitestOf = (project: string, args: readonly string[] = []): Promise<Ran> =>
  run(bin("vitest/vitest.mjs"), ["run", "--root", project, ...args], project);

/**
 * `.agboss/types.d.ts` as the project's `npm run types` writes it (#272): `agboss check` on an
 * application of `src/` types every workflow there. Its verdict is the tests' to check, not this helper's.
 */
export async function writeTypes(project: string): Promise<void> {
  const application = sourceFiles(project, ["src"]).find((file) =>
    file.endsWith(".application.ts"),
  );
  if (application !== undefined) await agbossIn(project, ["check", "--application", application]);
}

/**
 * #289: the project's workflow modules pass `@stylistic/newline-per-chained-call` — the repo's rule
 * is on for each of them (`ignoreChainWithDepth: 1`) and ESLint finds nothing.
 */
export async function expectOneCallPerLine(
  project: string,
  folders: readonly string[],
): Promise<void> {
  const workflows = sourceFiles(project, folders).filter((f) => f.endsWith(".workflow.ts"));
  for (const workflow of workflows) {
    const printed = await run(
      bin("eslint/bin/eslint.js"),
      ["--no-ignore", "--print-config", workflow],
      repo,
    );
    const { rules } = JSON.parse(printed.stdout) as { rules: Record<string, unknown> };
    expect(rules["@stylistic/newline-per-chained-call"], workflow).toEqual([
      2,
      { ignoreChainWithDepth: 1 },
    ]);
  }
  const lint = await eslintOf(project, folders);
  expect(lint.ok, lint.out).toBe(true);
}

/** tsc (on freshly written types), ESLint and prettier — all clean, with the output on failure. */
export async function expectStaticChecks(
  project: string,
  folders: readonly string[],
): Promise<void> {
  await writeTypes(project);
  const tsc = await tscOf(project);
  expect(tsc.out, "tsc").toBe("");
  await expectOneCallPerLine(project, folders);
  const prettier = await prettierOf(project, folders);
  expect(prettier.ok, prettier.out).toBe(true);
}
