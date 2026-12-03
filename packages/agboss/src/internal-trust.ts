/**
 * The trust model's pure building blocks (#1466, ADR-0038), read by the CLI's `eval surfaces` and by the
 * build manifest (#1461): the canonical form and the surfaces.
 */
export {
  canonicalDigest,
  canonicalJson,
  functionSourceDigest,
  sha256Hex,
  SurfaceError,
  SURFACE_FORMAT_VERSION,
  type CanonicalOptions,
  type FunctionDigest,
} from "./trust/canonical.js";
export {
  BoundMismatch,
  diffParts,
  itemIdOf,
  surfaceOf,
  SurfaceKind,
  unmatchedMessageOf,
  unmatchedSurfaces,
  type BoundFinding,
  type PartsDiff,
  type Surface,
} from "./trust/surface.js";
export {
  modelIdentityDigest,
  promptIdentityDigest,
  type ModelHop,
  type ModelIdentity,
  type PromptIdentity,
} from "./trust/digests.js";
export {
  caseSurfaceOf,
  classIdOf,
  judgeEvidenceOf,
  judgeSurfaceOf,
  projectPolicySurfaceOf,
  RUNTIME_COMPILER_OPTIONS,
  suitePolicySurfaceOf,
  surfacesOfSuite,
  type CaseEvidence,
  type JudgeEvidence,
  type ProjectPolicyEvidence,
  type SurfaceContext,
} from "./eval/surface/index.js";
export { policyOfYaml } from "./trust/policy-file.js";
