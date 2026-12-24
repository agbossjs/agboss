/**
 * The build manifest (#1461, ADR-0042): one file, `agboss.manifest.json`, that says what a build is — the
 * code it carries, the files it will run, and for every profile the configuration, the models and the
 * prompts it resolves. `agboss build` writes it, the gate attests it, start verifies it offline. Its
 * `manifestHash` is the build's `buildId` (decision 51). It holds references, never a secret value.
 */

/** The file `agboss build` writes into the build's output directory. */
export const MANIFEST_FILE = "agboss.manifest.json";

/**
 * The version of the manifest's format: a change of what a hash covers is a new version, not a silent new hash.
 * 2: a model slot seals its fallback chain, and `modelIdentityDigest` covers it (0.1.3 wrote 1, the chain empty).
 */
export const MANIFEST_FORMAT_VERSION = 2;

/** The SSHSIG namespace of an attestation (ADR-0038: one namespace per role). */
export const BUILD_ATTESTATION_NAMESPACE = "agboss.build-attestation.v1";

/** How firmly a model's version is named (decisions 63 and 67). */
export enum SnapshotKind {
  /** A dated or versioned ID, a digest, or an explicit `modelSnapshot`. */
  Pinned = "pinned",
  /** The provider's own version, observed by the gate and sealed. Written by `gate run` (#1464), never by `build`. */
  Observed = "observed",
  /** A name that can move behind the provider's back (`gpt-4.1`, `fast`). */
  UnversionedAlias = "unversioned-alias",
}

/** One model of a slot: the primary or a fallback hop. */
export interface ManifestModelHop {
  readonly provider: string;
  readonly model: string;
  readonly modelSnapshot?: string;
  readonly snapshotKind: SnapshotKind;
}

/** What a model slot is, as the profile resolves it. */
export interface ManifestModel extends ManifestModelHop {
  /** Sampling, reasoning and caching as resolved (the model's own name is `model`). */
  readonly generationParameters: Readonly<Record<string, unknown>>;
  /** The hops a call falls back to, each with its own identity. */
  readonly fallbackChain: readonly ManifestModelHop[];
  /** `modelIdentityDigest` of the above: no transport endpoint in it (decision 74). */
  readonly modelIdentityDigest: string;
}

/** What a prompt slot is: the digest of the text the model reads, variables resolved. */
export interface ManifestPrompt {
  readonly renderedPromptDigest: string;
}

/** One profile: what a start under it resolves. */
export interface ProfileManifest {
  /** `configHash` by workflow name. */
  readonly workflows: Readonly<Record<string, string>>;
  /** What `configHash` strips: operational limits, provider drivers, budgets' scopes, storage kinds. */
  readonly runtimeConfigHash: string;
  readonly models: Readonly<Record<string, ManifestModel>>;
  readonly prompts: Readonly<Record<string, ManifestPrompt>>;
}

/**
 * The verified provenance of the framework's own packages (#1485): written by `gate run`, read by start.
 * Declared here so the format has a place for it; `agboss build` leaves it `null`.
 */
export interface PackageProvenance {
  readonly packages: Readonly<
    Record<
      string,
      {
        readonly version: string;
        readonly integrity: string;
        readonly developmentOnly: boolean;
        readonly status: "verified" | "overridden";
        readonly repository: string;
        readonly workflow: string;
        readonly commitHash: string;
        readonly transparencyLogEntry: string;
        readonly verifiedAt: string;
        readonly overrideReason?: string;
      }
    >
  >;
}

/** The manifest without its attestation: what `manifestHash` hashes. */
export interface BuildManifestBody {
  readonly formatVersion: number;
  /** `@agboss/core`'s version. */
  readonly coreVersion: string;
  /** The digest of the lockfile (it stands for `node_modules`: no reproducible build is claimed). */
  readonly lockfileDigest: string;
  /** The digest of the runtime-affecting `tsconfig.json` options (decision 80), `""` when the project has none. */
  readonly tsconfigDigest: string;
  /** The `sourceDigest` of every component class (the shared analyzer), by class name. */
  readonly sourceDigests: Readonly<Record<string, string>>;
  /** The executable files of the output directory, by relative path, each as a sha256. */
  readonly files: Readonly<Record<string, string>>;
  /** The digest of `files`: the compiled code that runs, bound to the manifest. */
  readonly runtimeArtifactDigest: string;
  /** The profiles the gate attests (sealed from `gates.yaml`); empty: nothing is held to the manifest. */
  readonly policyAttestedProfiles: readonly string[];
  /** By canonical profile key (`prod`, `prod,economy`). */
  readonly profiles: Readonly<Record<string, ProfileManifest>>;
  readonly packageProvenance: PackageProvenance | null;
}

/** The attester's signature over `manifestHash`. */
export interface BuildAttestation {
  /** The attester's key fingerprint. */
  readonly signer: string;
  /** The registry the attestation is bound to (its first record's hash). */
  readonly registryGenesisHash: string;
  /** The sequence number of the registry's last record when it was signed: a retired attester counts only before its retirement. */
  readonly registrySequence: number;
  /** The armored SSHSIG over {@link attestationPayloadOf}. */
  readonly signature: string;
}

/** `agboss.manifest.json` as written. */
export interface BuildManifest extends BuildManifestBody {
  readonly attestation?: BuildAttestation;
}
