import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

/** The directories a `workspaces` entry names: a literal path or `dir/*`; any other pattern is not guessed. */
function workspaceDirsOf(root: string, patterns: unknown): string[] {
  const list = Array.isArray(patterns)
    ? patterns
    : ((patterns as { packages?: unknown } | undefined)?.packages ?? []);
  if (!Array.isArray(list)) throw new SurfaceError("workspaces", "not a list of patterns");
  return list.flatMap((pattern: unknown) => {
    if (typeof pattern !== "string")
      throw new SurfaceError("workspaces", "a pattern that is not text");
    if (/^[\w@.-]+(\/[\w@.-]+)*$/.test(pattern)) return [pattern];
    const star = /^([\w@.-]+(?:\/[\w@.-]+)*)\/\*$/.exec(pattern);
    if (star?.[1] === undefined)
      throw new SurfaceError("workspaces", "a pattern the policy surface cannot resolve");
    const base = star[1];
    const parent = join(root, base);
    return existsSync(parent)
      ? readdirSync(parent, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => `${base}/${entry.name}`)
      : [];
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
  for (const dir of workspaceDirsOf(root, manifest.workspaces).sort()) {
    const child = join(root, dir, "package.json");
    const scripts = existsSync(child) ? scriptsIn(child) : undefined;
    if (scripts !== undefined) taken[dir] = scripts;
  }
  return Object.keys(taken).length === 0 ? undefined : taken;
}

/** The `compilerOptions` of `tsconfig.json`, its `extends` chain resolved. */
function compilerOptionsOf(root: string): Readonly<Record<string, unknown>> | undefined {
  const file = first(root, ["tsconfig.json"]);
  if (file === undefined) return undefined;
  const read = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
  if (read.config === undefined) return undefined;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, file);
  return parsed.options;
}

/** The digests of the test runner's and the bundler's configuration files, by file name. */
function runnerDigestsOf(root: string): string | undefined {
  const files = readdirSync(root)
    .filter((name) => RUNNER_CONFIG.test(name))
    .sort();
  if (files.length === 0) return undefined;
  return canonicalDigest(files.map((name) => [name, readFileSync(join(root, name), "utf8")]));
}

/** The surface of the project's own policy at `root`. */
export function policySurfaceOf(root: string, context: SurfaceContext): Surface {
  const gates = gatesOf(root);
  const scripts = scriptsOf(root);
  const compilerOptions = compilerOptionsOf(root);
  const runnerConfigDigest = runnerDigestsOf(root);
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
