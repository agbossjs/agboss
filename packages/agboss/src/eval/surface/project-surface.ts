import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { canonicalOptionsOf, type SurfaceContext } from "./context.js";

/**
 * The protected surface of the project's own policy (#1466, decisions 11, 39 and 80): the gate's
 * `gates.yaml`, every script of the project and its workspaces, the test runner's configuration, the
 * runtime-affecting compiler options of `tsconfig.json` and the signature level it requires. Not the set
 * of registered suites: removing one is `orphaned` in the ledger.
 */

/** The compiler options that change what the code does at run time; the rest of a `tsconfig` is not protected. */
export const RUNTIME_COMPILER_OPTIONS = [
  "target",
  "module",
  "useDefineForClassFields",
  "experimentalDecorators",
  "emitDecoratorMetadata",
  "verbatimModuleSyntax",
  "jsx",
] as const;

/** What the caller reads from the project. */
export interface ProjectPolicyEvidence {
  /** The parsed `gates.yaml`; `undefined` when the file is absent (an absent policy is a surface of its own). */
  readonly policy?: unknown;
  /** Every script of the project's `package.json` and of each workspace's, whole, by the directory of the manifest. */
  readonly scripts?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The digest of the test runner's configuration file (`vitest.config.*`). */
  readonly runnerConfigDigest?: string;
  /** The `compilerOptions` of `tsconfig.json`; only `RUNTIME_COMPILER_OPTIONS` are taken. */
  readonly compilerOptions?: Readonly<Record<string, unknown>>;
  /** The signature level the policy requires: `hardware`, `ssh-key` or `none`. */
  readonly signatureLevel?: string;
}

/** The surface of the project's policy. */
export function projectPolicySurfaceOf(
  evidence: ProjectPolicyEvidence,
  context: SurfaceContext = {},
): Surface {
  const options = evidence.compilerOptions;
  return surfaceOf(
    SurfaceKind.ProjectPolicy,
    itemIdOf.projectPolicy,
    {
      policy: evidence.policy ?? null,
      scripts: evidence.scripts,
      runnerConfig: evidence.runnerConfigDigest,
      compiler:
        options === undefined
          ? undefined
          : Object.fromEntries(
              RUNTIME_COMPILER_OPTIONS.filter((key) => key in options).map((key) => [
                key,
                options[key],
              ]),
            ),
      signature: evidence.signatureLevel ?? "hardware",
    },
    canonicalOptionsOf(context),
  );
}
