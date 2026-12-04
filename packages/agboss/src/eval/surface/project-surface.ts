import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { canonicalOptionsOf, type SurfaceContext } from "./context.js";

/**
 * The protected surface of the project's own policy (#1466, decision 113, ADR-0038): the gate's
 * `gates.yaml`, the signature level it requires and a digest of the project's files — everything outside
 * the working directories of code and tests, so the test runner's and bundler's config, `package.json`,
 * the lockfile, scripts and CI definitions are in without anything reading them. No JavaScript is parsed.
 * Not the set of registered suites: removing one is `orphaned` in the ledger.
 */

/** The compiler options that change what the code does at run time: the build manifest and the cache key record them (#863, #1461). */
export const RUNTIME_COMPILER_OPTIONS = [
  "target",
  "module",
  "useDefineForClassFields",
  "experimentalDecorators",
  "emitDecoratorMetadata",
  "verbatimModuleSyntax",
  "jsx",
] as const;

/** The part name of one file of the policy area. */
const policyFilePartOf = (path: string): string => `file:${path}`;

/** What the caller reads from the project. */
export interface ProjectPolicyEvidence {
  /** The parsed `gates.yaml`; `undefined` when the file is absent (an absent policy is a surface of its own). */
  readonly policy?: unknown;
  /**
   * Every file of the policy area: the POSIX path relative to the project root to the sha256 of its
   * bytes (line endings of a text file as `\n`). Each is a part of its own, so a reviewer is told the
   * exact paths that changed.
   */
  readonly files?: Readonly<Record<string, string>>;
  /** The signature level the policy requires: `hardware`, `ssh-key` or `none`. */
  readonly signatureLevel?: string;
}

/** The surface of the project's policy. */
export function projectPolicySurfaceOf(
  evidence: ProjectPolicyEvidence,
  context: SurfaceContext = {},
): Surface {
  const files = Object.fromEntries(
    Object.entries(evidence.files ?? {}).map(([path, digest]) => [policyFilePartOf(path), digest]),
  );
  return surfaceOf(
    SurfaceKind.ProjectPolicy,
    itemIdOf.projectPolicy,
    { ...files, policy: evidence.policy ?? null, signature: evidence.signatureLevel ?? "hardware" },
    canonicalOptionsOf(context),
  );
}
