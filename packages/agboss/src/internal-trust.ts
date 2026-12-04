/**
 * The trust model's pure building blocks (#1466, #1467; ADR-0038), read by the CLI's `eval surfaces`,
 * `eval approve` and `gate check` and by the build manifest (#1461): the canonical form and the surfaces.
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
  judgeFixturesPartOf,
  judgeSurfaceOf,
  projectPolicySurfaceOf,
  RUNTIME_COMPILER_OPTIONS,
  suitePolicySurfaceOf,
  surfacesOfSuite,
  type CaseEvidence,
  type JudgeEvidence,
  type ProjectPolicyEvidence,
  type SuiteFiles,
  type SurfaceContext,
} from "./eval/surface/index.js";
export { policyOfYaml } from "./trust/policy-file.js";
export {
  APPROVAL_NAMESPACE,
  cutoffDigestOf,
  genesisHashOf,
  registryRecordHash,
  nextRegistryPayload,
  parseRegistry,
  registryPayloadOf,
  RegistryCode,
  SIGNERS_NAMESPACE,
  SignerRole,
  type NewRegistryRecord,
  type RegisteredSigner,
  type RegistryFinding,
  type RegistryPayload,
  type RegistryPin,
  type RegistryRecord,
  type RegistrySigner,
  type VerifiedRegistry,
} from "./trust/registry.js";
export { checkpointOf, registryNotExtendedFindings } from "./trust/registry-pin.js";
export { verifyRegistry } from "./trust/registry-verify.js";
export {
  ChangeKind,
  isRetirement,
  LedgerCode,
  parseLedger,
  recordIdOf,
  type LedgerBatch,
  type ApprovalLedgerEntry,
  batchFingerprintOf,
  ledgerFinding,
  type LedgerFinding,
  type SigningMode,
  type VerifiedLedger,
  type VerifiedRecord,
} from "./trust/ledger.js";
export { verifyLedger } from "./trust/ledger-verify.js";
export { approvedSigningLevelOf } from "./trust/policy-level.js";
export {
  baselineItemIdOf,
  deriveStates,
  findingsOfStatuses,
  forkFindingsOf,
  headsOf,
  ItemState,
  linesMissingFrom,
  notAppendedFindings,
  type CurrentItem,
  type ItemStatus,
} from "./trust/ledger-state.js";
export {
  batchPayloadOf,
  groupChanges,
  lineOfBatch,
  textToSign,
  waitingOf,
  type ChangeGroup,
  type ItemToSign,
  type Waiting,
} from "./trust/batch.js";
export { fingerprintOf, publicKeyOfLine, type SshPublicKey } from "./trust/ssh-key.js";
export { signSshsig, verifySshsig } from "./trust/sshsig.js";
export {
  attributeFailure,
  ExpectationChange,
  FailureAttribution,
  intentCovers,
  intentDraftOf,
  intentFindings,
  intentItemIdOf,
  intentPathOf,
  intentSurfaceOf,
  intentTextOf,
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  isIntentGuarded,
  isInvariantCohort,
  parseIntentChange,
  scopeProblemsOf,
  semanticMovesOf,
  type CaseAttribution,
  type CurrentIntent,
  type DraftIntent,
  type FailureFacts,
  type IntentChange,
  type IntentCheckInput,
  type IntentDriftSuspected,
  type IntentEvidence,
  type ParsedIntent,
  renameMovedWhy,
} from "./eval/intent/index.js";
