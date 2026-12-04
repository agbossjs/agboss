import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  canonicalDigest,
  policyOfYaml,
  projectPolicySurfaceOf,
  SurfaceError,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import ts from "typescript";

/**
 * The project's own policy surface, read from the files at its root (#1466, decisions 11, 39 and 80):
 * `gates.yaml`, every script of the project and of its workspaces, the test runner's and bundler's
 * config, the runtime-affecting compiler options (with `extends` followed) and the signature level. A
 * missing file is an absent part, never a guess.
 */

const first = (root: string, names: readonly string[]): string | undefined =>
  names.map((name) => join(root, name)).find((path) => existsSync(path));

const GATES = ["gates.yaml", "gates.yml"];
/** Every config file of the test runner and the bundler: vitest, vite and a vitest workspace, any extension. */
const RUNNER_CONFIG =
  /^(vitest\.config|vite\.config|vitest\.workspace)\.(ts|mts|cts|js|mjs|cjs|json)$/;

/** The parsed `gates.yaml` of a project; none when it has none. */
export function gatesOf(root: string): { signing?: { mode?: string } } | undefined {
  const file = first(root, GATES);
  return file === undefined
    ? undefined
    : (policyOfYaml(readFileSync(file, "utf8")) as { signing?: { mode?: string } } | undefined);
}

/** The `scripts` of one `package.json`; none when there is no file or no scripts. */
const scriptsIn = (file: string): Record<string, string> | undefined =>
  (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> }).scripts;

/** The directories one workspace pattern names: a literal path or `dir/*`; any other pattern is not guessed. */
function dirsOfPattern(root: string, pattern: unknown): string[] {
  if (typeof pattern !== "string")
    throw new SurfaceError({ path: "workspaces", reason: "a pattern that is not text" });
  if (/^[\w@.-]+(\/[\w@.-]+)*$/.test(pattern)) return [pattern];
  const star = /^([\w@.-]+(?:\/[\w@.-]+)*)\/\*$/.exec(pattern);
  if (star?.[1] === undefined)
    throw new SurfaceError({
      path: "workspaces",
      reason: "a pattern the policy surface cannot resolve",
    });
  const parent = join(root, star[1]);
  if (!existsSync(parent)) return [];
  return readdirSync(parent, { withFileTypes: true }).flatMap((entry) => {
    // a link could lead outside the project or to a directory that changes without the project: not followed, not skipped
    if (entry.isSymbolicLink())
      throw new SurfaceError({
        path: "workspaces",
        reason: "a workspace entry that is a symbolic link",
      });
    return entry.isDirectory() ? [`${star[1] ?? ""}/${entry.name}`] : [];
  });
}

/** The `packages` of a `{ packages: [...] }` workspaces object; none for anything else. */
const packagesOf = (value: unknown): unknown =>
  typeof value === "object" && value !== null && "packages" in value ? value.packages : undefined;

/** The workspace patterns every manager's manifest names: `package.json`, `pnpm-workspace.yaml`, `lerna.json`, `rush.json`. */
function workspacePatternsOf(root: string, manifest: { workspaces?: unknown }): unknown[] {
  const lists: unknown[] = [];
  const own = manifest.workspaces;
  if (own !== undefined) lists.push(Array.isArray(own) ? own : packagesOf(own));
  const pnpm = first(root, ["pnpm-workspace.yaml", "pnpm-workspace.yml"]);
  if (pnpm !== undefined)
    lists.push(
      (policyOfYaml(readFileSync(pnpm, "utf8")) as { packages?: unknown } | null)?.packages,
    );
  const lerna = first(root, ["lerna.json"]);
  if (lerna !== undefined) {
    const packages = (JSON.parse(readFileSync(lerna, "utf8")) as { packages?: unknown }).packages;
    // lerna with no list uses the package manager's workspaces
    if (packages !== undefined) lists.push(packages);
  }
  const rush = first(root, ["rush.json"]);
  if (rush !== undefined) {
    const projects = (JSON.parse(readFileSync(rush, "utf8")) as { projects?: unknown }).projects;
    if (!Array.isArray(projects))
      throw new SurfaceError({
        path: "rush.json",
        reason: "a project list the policy surface cannot read",
      });
    lists.push(projects.map((one: { projectFolder?: unknown }) => one.projectFolder));
  }
  return lists.flatMap((list) => {
    if (!Array.isArray(list))
      throw new SurfaceError({
        path: "workspaces",
        reason: "a workspace list the policy surface cannot read",
      });
    return list as unknown[];
  });
}

/**
 * Every script of the project's `package.json` and of each workspace's, whole. A script runs other scripts,
 * `npx`, `node`, another package manager; what it reaches cannot be told by reading its text, so none of
 * it is left out. Editing any script is then a policy change.
 */
function scriptsOf(root: string): Readonly<Record<string, Record<string, string>>> | undefined {
  const file = first(root, ["package.json"]);
  if (file === undefined) return undefined;
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { workspaces?: unknown };
  const taken: Record<string, Record<string, string>> = {};
  const own = scriptsIn(file);
  if (own !== undefined) taken["."] = own;
  const dirs = new Set(
    workspacePatternsOf(root, manifest).flatMap((one) => dirsOfPattern(root, one)),
  );
  for (const dir of [...dirs].sort()) {
    const child = join(root, dir, "package.json");
    const scripts = existsSync(child) ? scriptsIn(child) : undefined;
    if (scripts !== undefined) taken[dir] = scripts;
  }
  return Object.keys(taken).length === 0 ? undefined : taken;
}

/** The `compilerOptions` of `tsconfig.json`, its `extends` chain resolved. */
export function compilerOptionsOf(root: string): Readonly<Record<string, unknown>> | undefined {
  const file = first(root, ["tsconfig.json"]);
  if (file === undefined) return undefined;
  const read = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
  if (read.config === undefined) return undefined;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, file);
  return parsed.options;
}

const CODE = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
const MAX_REACHED = 5000;

/** The file a relative reference names: itself, with an extension, or a directory's index; none when nothing is there. */
function fileOf(root: string, from: string, reference: string): string | undefined {
  const base = resolve(dirname(from), reference);
  const stem = base.replace(/\.(c|m)?js$/, "");
  const tries = [
    base,
    ...CODE.map((ext) => base + ext),
    ...CODE.map((ext) => stem + ext),
    ...CODE.map((ext) => join(base, `index${ext}`)),
  ];
  const found = tries.find((one) => existsSync(one) && statSync(one).isFile());
  return found !== undefined && !relative(root, found).startsWith("..") ? found : undefined;
}

/** The files named by `--config <file>`, `--config=<file>` and `-c <file>` in the scripts' bodies. */
function configsNamedBy(
  scripts: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): string[] {
  return Object.values(scripts ?? {}).flatMap((one) =>
    Object.values(one).flatMap((body) =>
      [...body.matchAll(/(?:--config[=\s]|\s-c\s)\s*["']?([^\s"'&|;]+)/g)].flatMap(
        (m) => m[1] ?? [],
      ),
    ),
  );
}

/** Whether `node` loads a module by a name computed at run time: `import(expr)` or `require(expr)`. */
const isComputedLoad = (node: ts.Node): boolean =>
  ts.isCallExpression(node) &&
  (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
  !(node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0] as ts.Node));

/** A config that loads a module by a computed name reaches code its text does not name: the surface cannot follow it. */
function refuseComputedLoads(file: string, text: string): void {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (isComputedLoad(node))
      throw new SurfaceError({
        path: "runner-config",
        reason: `${relative(dirname(file), file)} loads a module by a name computed at run time (import(expr) or require(expr)): the policy surface cannot follow it`,
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** The files one file refers to by a relative path. */
function referencedBy(root: string, file: string, text: string): string[] {
  if (!CODE.some((ext) => file.endsWith(ext))) return [];
  if (!file.endsWith(".json")) refuseComputedLoads(file, text);
  return [...text.matchAll(/["'`](\.{1,2}\/[^"'`\s]*)["'`]/g)].flatMap(
    (match) => fileOf(root, file, match[1] ?? "") ?? [],
  );
}

/**
 * The test runner's and the bundler's configuration, with every file it reaches by a relative reference —
 * `setupFiles`, `globalSetup`, an imported config module — and every config a script names with `--config`:
 * a setup file that neuters `expect` is the policy, as the config is. By content, by path. A config, what it
 * names, what those import: the framework's own sources an alias points at are beyond that, which is the
 * project's code, not its runner's policy.
 */
function runnerDigestsOf(
  root: string,
  scripts: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): string | undefined {
  const start = [
    ...readdirSync(root)
      .filter((name) => RUNNER_CONFIG.test(name))
      .map((name) => join(root, name)),
    ...configsNamedBy(scripts).flatMap((name) => fileOf(root, join(root, "x"), name) ?? []),
  ];
  if (start.length === 0) return undefined;
  const reached = new Map<string, string>();
  let queue = [...new Set(start)];
  // the closure is followed to its end; a project that reaches more files than the cap is refused, never cut short
  while (queue.length > 0) {
    const next: string[] = [];
    for (const file of queue.filter((one) => !reached.has(one))) {
      if (reached.size >= MAX_REACHED)
        throw new SurfaceError({
          path: "runner-config",
          reason: "reaches more files than the policy surface follows",
        });
      const text = readFileSync(file, "utf8");
      reached.set(file, text);
      next.push(...referencedBy(root, file, text).filter((one) => !reached.has(one)));
    }
    queue = next;
  }
  return canonicalDigest([...reached].map(([file, text]) => [relative(root, file), text]).sort());
}

/** The surface of the project's own policy at `root`. */
export function policySurfaceOf(root: string, context: SurfaceContext): Surface {
  const gates = gatesOf(root);
  const scripts = scriptsOf(root);
  const compilerOptions = compilerOptionsOf(root);
  const runnerConfigDigest = runnerDigestsOf(root, scripts);
  return projectPolicySurfaceOf(
    {
      policy: gates,
      ...(scripts === undefined ? {} : { scripts }),
      ...(runnerConfigDigest === undefined ? {} : { runnerConfigDigest }),
      ...(compilerOptions === undefined ? {} : { compilerOptions }),
      ...(gates?.signing?.mode === undefined ? {} : { signatureLevel: gates.signing.mode }),
    },
    context,
  );
}
