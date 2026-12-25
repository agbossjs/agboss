/**
 * The build manifest's building blocks (#1461, ADR-0042), read by the CLI's `agboss build` and by tests:
 * the format, the hashes, the profile a build seals, the attestation and the check start makes.
 */
export {
  BUILD_ATTESTATION_NAMESPACE,
  MANIFEST_FILE,
  MANIFEST_FORMAT_VERSION,
  SnapshotKind,
  type BuildAttestation,
  type BuildManifest,
  type BuildManifestBody,
  type ManifestModel,
  type ManifestModelHop,
  type ManifestPrompt,
  type PackageProvenance,
  type ProfileManifest,
} from "./manifest/manifest-types.js";
export { bodyOf, manifestHashOf, runtimeArtifactDigestOf } from "./manifest/manifest-hash.js";
export {
  differenceOf,
  inventoryOf,
  isSame,
  type InventoryDifference,
} from "./manifest/inventory.js";
export {
  canonicalProfileKeyOf,
  profileKeyOf,
  profileManifestOf,
  runtimeConfigHashOf,
} from "./manifest/manifest-profile.js";
export { manifestModelsOf, snapshotKindOf } from "./manifest/model-slots.js";
export {
  attestationOf,
  attestationPayloadOf,
  attestationProblemOf,
} from "./manifest/attestation.js";
export {
  BuildCode,
  buildRefusalOf,
  OVERRIDE_VARIABLE,
  type BuildProblem,
} from "./manifest/build-error.js";
export { profileProblemsOf } from "./manifest/build-problems.js";
export {
  BuildStatus,
  UNATTESTED_BUILD,
  type PackageProvenanceSummary,
  type StartedBuild,
} from "./manifest/build-status.js";
export {
  checkBuildAtStart,
  overrideReasonOf,
  type BuildCheckInput,
} from "./manifest/start-check.js";
export * from "./internal-reflection.js";
