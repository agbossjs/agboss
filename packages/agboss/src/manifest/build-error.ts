/**
 * Why a build cannot start or be written (#1461). Each code is stable; a message names files, workflows and
 * slots, never a value of the environment, a prompt or a key.
 */
export enum BuildCode {
  ManifestMissing = "build.manifest-missing",
  ManifestInvalid = "build.manifest-invalid",
  FormatUnsupported = "build.format-unsupported",
  ProfileNotAttested = "build.profile-not-attested",
  NotAttested = "build.not-attested",
  RegistryMissing = "build.registry-missing",
  RegistryInvalid = "build.registry-invalid",
  AttestationInvalid = "build.attestation-invalid",
  FilesDiffer = "build.files-differ",
  ProfileDiffers = "build.profile-differs",
  CoreVersion = "build.core-version",
  SymbolicLink = "build.symbolic-link",
  NodeModulesInOutput = "build.node-modules-in-output",
  EntryNotInBuild = "build.entry-not-in-build",
  OverrideInvalid = "build.override-invalid",
  PackageProvenance = "build.package-provenance",
}

/** A build that is not what was checked, or a manifest that cannot be read. */
export class BuildError extends Error {
  readonly code: BuildCode;
  constructor(code: BuildCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "BuildError";
    this.code = code;
  }
}

/** Why a build cannot start, of an error that says so (`BuildError`); `undefined` for any other. */
export const buildRefusalOf = (error: unknown): string | undefined =>
  error instanceof BuildError ? error.message : undefined;

/** A start refused: the build is not attested. Lists every difference found, then how to go on. */
export class BuildNotAttestedError extends BuildError {
  readonly problems: readonly BuildProblem[];
  constructor(problems: readonly BuildProblem[]) {
    const [first] = problems;
    super(
      first?.code ?? BuildCode.NotAttested,
      `not attested: ${problems.map((one) => one.message).join("; ")} — start the build the gate attested, or ` +
        `start on purpose with ${OVERRIDE_VARIABLE}=<reason> (the reason is recorded)`,
    );
    this.name = "BuildNotAttestedError";
    this.problems = problems;
  }
}

/** One difference between the running build and its manifest. */
export interface BuildProblem {
  readonly code: BuildCode;
  readonly message: string;
}

/** The one switch that lets an unattested build start or a model-snapshot mismatch go on, with a reason (AC5). */
export const OVERRIDE_VARIABLE = "AGBOSS_UNATTESTED_START_REASON";
