import { existsSync, readFileSync } from "node:fs";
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
 * `gates.yaml`, the resolved `test` and `build` script bodies, the test runner's config, the runtime-affecting
 * compiler options and the signature level. A missing file is an absent part, never a guess.
 */

const first = (root: string, names: readonly string[]): string | undefined =>
  names.map((name) => join(root, name)).find((path) => existsSync(path));

const GATES = ["gates.yaml", "gates.yml"];
const RUNNER = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs"];

/** The parsed `gates.yaml` of a project; none when it has none. */
export function gatesOf(root: string): { signing?: { mode?: string } } | undefined {
  const file = first(root, GATES);
  return file === undefined
    ? undefined
    : (policyOfYaml(readFileSync(file, "utf8")) as { signing?: { mode?: string } } | undefined);
}

/** The `test` and `build` scripts of `package.json`: what `tests.command` and `build.command` run. */
function scriptsOf(root: string): Readonly<Record<string, string>> | undefined {
  const file = first(root, ["package.json"]);
  if (file === undefined) return undefined;
  const scripts = (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> })
    .scripts;
  return scripts === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries(scripts).filter(([name]) => name === "test" || name === "build"),
      );
}

/** The `compilerOptions` of `tsconfig.json`. */
function compilerOptionsOf(root: string): Readonly<Record<string, unknown>> | undefined {
  const file = first(root, ["tsconfig.json"]);
  if (file === undefined) return undefined;
  const config = ts.readConfigFile(file, (path) => ts.sys.readFile(path)).config as
    { compilerOptions?: Record<string, unknown> } | undefined;
  return config?.compilerOptions;
}

/** The digest of the test runner's configuration; none when there is none. */
function runnerDigestOf(root: string): string | undefined {
  const file = first(root, RUNNER);
  return file === undefined ? undefined : canonicalDigest(readFileSync(file, "utf8"));
}

/** The surface of the project's own policy at `root`. */
export function policySurfaceOf(root: string, context: SurfaceContext): Surface {
  const gates = gatesOf(root);
  const scripts = scriptsOf(root);
  const compilerOptions = compilerOptionsOf(root);
  const runnerConfigDigest = runnerDigestOf(root);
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
