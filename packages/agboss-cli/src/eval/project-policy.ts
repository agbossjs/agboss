import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  policyOfYaml,
  projectPolicySurfaceOf,
  SurfaceError,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import ts from "typescript";
import { textOption, type CommandContext } from "../cli/context.js";
import { DEFAULT_BASELINE_DIR } from "./baseline.js";
import { trustPathsOf } from "./trust-store.js";
import { policyFilesOf, type PolicyScanOptions } from "./policy-files.js";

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
  if (read.config === undefined) return undefined;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, file);
  return parsed.options;
}

/** The surface of the project's own policy at `root`; `options.excluded` are the files the command's own options name (the ledger, the registry, the baselines). */
export function policySurfaceOf(
  root: string,
  context: SurfaceContext,
  options: PolicyScanOptions = {},
): Surface {
  const gates = gatesOf(root);
  return projectPolicySurfaceOf(
    {
      policy: gates,
      files: policyFilesOf(root, gates, options),
      ...(gates?.signing?.mode === undefined ? {} : { signatureLevel: gates.signing.mode }),
    },
    context,
  );
}

/** What the command's own options name and the policy area leaves out: the ledger, the registry and the baselines (each is protected another way, and a policy hash inside one would be a cycle). */
export function policyExclusionsOf(context: CommandContext, root: string): PolicyScanOptions {
  const paths = trustPathsOf(context, root);
  const baselines = resolve(
    context.io.cwd,
    textOption(context.values, "baseline-dir") ?? join(root, DEFAULT_BASELINE_DIR),
  );
  return { excluded: [paths.ledger, paths.signers, baselines] };
}
