import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalDigest,
  policyOfYaml,
  projectPolicySurfaceOf,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import ts from "typescript";

/**
 * The project's own policy surface, read from the files at its root (#1466, decisions 11, 39 and 80):
 * `gates.yaml`, the scripts the gate runs with the scripts they call, the test runner's and bundler's
 * config, the runtime-affecting compiler options (with `extends` followed) and the signature level. A
 * missing file is an absent part, never a guess.
 */

const first = (root: string, names: readonly string[]): string | undefined =>
  names.map((name) => join(root, name)).find((path) => existsSync(path));

const GATES = ["gates.yaml", "gates.yml"];
/** Every config file of the test runner and the bundler: vitest, vite and a vitest workspace, any extension. */
const RUNNER_CONFIG =
  /^(vitest\.config|vite\.config|vitest\.workspace)\.(ts|mts|cts|js|mjs|cjs|json)$/;
const MAX_SCRIPT_DEPTH = 8;

/** The parsed `gates.yaml` of a project; none when it has none. */
export function gatesOf(root: string): { signing?: { mode?: string } } | undefined {
  const file = first(root, GATES);
  return file === undefined
    ? undefined
    : (policyOfYaml(readFileSync(file, "utf8")) as { signing?: { mode?: string } } | undefined);
}

/** The scripts a script runs by name (`npm run x`, `yarn run x`, `pnpm run x`, `pnpm x` is not guessed). */
const calledBy = (body: string): string[] =>
  [
    ...body.matchAll(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)(?:-[^\s]+\s+)*([\w:.-]+)/g),
  ].flatMap((one) => one[1] ?? []);

/** `test` and `build`, their `pre`/`post` lifecycle scripts, and every script they call, recursively. */
function scriptsOf(root: string): Readonly<Record<string, string>> | undefined {
  const file = first(root, ["package.json"]);
  if (file === undefined) return undefined;
  const all = (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> })
    .scripts;
  if (all === undefined) return undefined;
  const taken: Record<string, string> = {};
  const take = (name: string, depth: number): void => {
    const body = all[name];
    if (body === undefined || name in taken || depth > MAX_SCRIPT_DEPTH) return;
    taken[name] = body;
    for (const called of calledBy(body)) take(called, depth + 1);
    take(`pre${name}`, depth + 1);
    take(`post${name}`, depth + 1);
  };
  for (const name of ["test", "build"]) take(name, 0);
  return taken;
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
