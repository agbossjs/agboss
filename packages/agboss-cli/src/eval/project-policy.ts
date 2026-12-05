import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  policyOfYaml,
  projectPolicySurfaceOf,
  SurfaceError,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import ts from "typescript";
import { policyFilesOf } from "./policy-files.js";

/**
 * The project's own policy surface (#1466, decision 113, ADR-0038): `gates.yaml`, the signature level and
 * a digest of every file of the project outside its code, tests and suites (`policy-files.ts`). Nothing
 * is parsed as JavaScript: the test runner's config, `package.json`, the lockfile, scripts and CI
 * definitions are in because they are files. A missing file is an absent part, never a guess.
 */

const first = (root: string, names: readonly string[]): string | undefined =>
  names.map((name) => join(root, name)).find((path) => existsSync(path));

const GATES = ["gates.yaml", "gates.yml"];
/** The parsed `gates.yaml` of a project; none when it has none. */
export function gatesOf(root: string): { signing?: { mode?: string } } | undefined {
  const file = first(root, GATES);
  if (file === undefined) return undefined;
  try {
    return policyOfYaml(readFileSync(file, "utf8")) as { signing?: { mode?: string } } | undefined;
  } catch {
    throw new SurfaceError({ path: "gates.yaml", reason: "a policy that is not valid YAML" });
  }
}

/** The `compilerOptions` of `tsconfig.json`, its `extends` chain resolved. */
export function compilerOptionsOf(root: string): Readonly<Record<string, unknown>> | undefined {
  const file = first(root, ["tsconfig.json"]);
  if (file === undefined) return undefined;
  const read = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, file);
  return parsed.options;
}

/** The surface of the project's own policy at `root`. */
export function policySurfaceOf(root: string, context: SurfaceContext): Surface {
  const gates = gatesOf(root);
  return projectPolicySurfaceOf(
    {
      policy: gates,
      files: policyFilesOf(root, gates),
      ...(gates?.signing?.mode === undefined ? {} : { signatureLevel: gates.signing.mode }),
    },
    context,
  );
}

/** A name in the project's folder (it has no `/`) of a runner's config. */
const RUNNER_CONFIG = /^(?:vitest\.(?:config|workspace)|vite\.config)\..+/u;

/** A runner config in the project and no `policy.include`: the residual boundary (ADR-0038) said out loud; none otherwise. */
export function runnerBoundaryWarningOf(root: string, gates: unknown): string | undefined {
  const policy = (gates as { policy?: { include?: unknown } } | undefined)?.policy;
  if (Array.isArray(policy?.include) && policy.include.length > 0) return undefined;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  if (!names.some((name) => RUNNER_CONFIG.test(name))) return undefined;
  return "policy area: setup files a test runner loads from tests/ (setupFiles, globalSetup) are not protected unless named in policy.include (ADR-0038)";
}
