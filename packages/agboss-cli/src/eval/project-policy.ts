import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  policyOfYaml,
  projectPolicySurfaceOf,
  SurfaceError,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import ts from "typescript";
import { runnerDigestsOf } from "./runner-config-closure.js";

/**
 * The project's own policy surface, read from the files at its root (#1466, decisions 11, 39 and 80):
 * `gates.yaml`, every script of the project and of its workspaces, the test runner's and bundler's
 * config, the runtime-affecting compiler options (with `extends` followed) and the signature level. A
 * missing file is an absent part, never a guess.
 */

const first = (root: string, names: readonly string[]): string | undefined =>
  names.map((name) => join(root, name)).find((path) => existsSync(path));

const GATES = ["gates.yaml", "gates.yml"];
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
