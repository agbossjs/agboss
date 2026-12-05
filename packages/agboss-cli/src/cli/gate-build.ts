import { writeFileSync } from "node:fs";
import {
  attestationPayloadOf,
  attestationProblemOf,
  BUILD_ATTESTATION_NAMESPACE,
  canonicalProfileKeyOf,
  manifestHashOf,
  publicKeyOfLine,
  SignerRole,
  type BuildManifest,
  type PackageProvenance,
  type RegisteredSigner,
  type VerifiedRegistry,
} from "@agboss/core/internal";
import { attestedProfilesOf, writeBuild, type WrittenBuild } from "../build.js";
import { publicKeyTextOf, signWithSshKeygen } from "../eval/ssh-sign.js";
import { readTrust } from "../eval/trust-store.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { applicationPathOf } from "./application-path.js";
import { textOption, trustedEnvOf, type CommandContext } from "./context.js";
import { CliError, EXIT_CODES } from "./errors.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";
import type { Stop } from "./gate-stop.js";

/**
 * The `build` and `attest` stages of `gate run` (#1461, ADR-0042, decision 106): after the stages before them
 * passed, `agboss build` writes the manifest of every profile the trigger attests — and seals the union of what
 * every trigger attests as `policyAttestedProfiles` — and the attester's key, CI's own, signs it in the namespace
 * `agboss.build-attestation.v1`: no hardware key, no network. A stage that fails keeps its layer's exit code.
 */

/** The file of the attester's private key: `--attest-key`, else `AGBOSS_ATTESTER_KEY_PATH`. */
export function attesterKeyOf(context: CommandContext): string | undefined {
  const given =
    textOption(context.values, "attest-key") ?? trustedEnvOf(context.io).AGBOSS_ATTESTER_KEY_PATH;
  return given === undefined || given === "" ? undefined : given;
}

/** The manifest of the build, unsigned. */
async function builtOf(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  build: NonNullable<GatesPolicy["build"]>,
  provenance: PackageProvenance | undefined,
): Promise<WrittenBuild> {
  const applicationFile = applicationPathOf(context).file;
  const attests = (policy.gates?.[trigger]?.attest ?? []).map(canonicalProfileKeyOf);
  return writeBuild(context, {
    root: rootOf(context, applicationFile),
    applicationFile,
    out: build.outputDirectory,
    command: build.command,
    selections: attests.length > 0 ? attests : [undefined],
    attested: attestedProfilesOf(policy),
    ...(provenance === undefined ? {} : { packageProvenance: provenance }),
  });
}

/** The registry the attestation is checked against: verified against its pin, with a first record. */
export function registryOf(
  context: CommandContext,
): VerifiedRegistry & { readonly genesisHash: string } {
  const { registry } = readTrust(context, rootOf(context, applicationPathOf(context).file));
  const broken = registry?.findings.find((one) => one.severity === "error");
  if (registry?.genesisHash === undefined || broken !== undefined)
    throw new CliError(
      "gate",
      "gate.attest-registry",
      `the build is not attested: ${broken === undefined ? "the project has no signers registry (signers.jsonl)" : `the registry does not verify (${broken.message})`}`,
    );
  return { ...registry, genesisHash: registry.genesisHash };
}

/** The registered signer the key at `keyPath` is, when it is an active attester. */
export function attesterOf(registry: VerifiedRegistry, keyPath: string): RegisteredSigner {
  const fingerprint = publicKeyOfLine(publicKeyTextOf(keyPath))?.fingerprint;
  const signer = [...registry.signers.values()].find((one) => one.key.fingerprint === fingerprint);
  if (signer?.role !== SignerRole.Attester || signer.status !== "active")
    throw new CliError(
      "gate",
      "gate.attest-signer",
      "the attester's key is not an active attester of the registry: agboss signers add --role attester",
    );
  return signer;
}

/** Signs the manifest with the attester's key and writes the attestation into it, after checking it against the registry. */
function attest(context: CommandContext, written: WrittenBuild, keyPath: string): string {
  const registry = registryOf(context);
  const signer = attesterOf(registry, keyPath);
  const sequence = registry.records.at(-1)?.seq ?? 0;
  const signature = signWithSshKeygen(
    keyPath,
    BUILD_ATTESTATION_NAMESPACE,
    attestationPayloadOf(manifestHashOf(written.manifest), registry.genesisHash, sequence),
    trustedEnvOf(context.io),
  );
  const attested: BuildManifest = {
    ...written.manifest,
    attestation: {
      signer: signer.key.fingerprint,
      registryGenesisHash: registry.genesisHash,
      registrySequence: sequence,
      signature,
    },
  };
  const refused = attestationProblemOf(attested, registry);
  if (refused !== undefined)
    throw new CliError(
      "gate",
      "gate.attest-invalid",
      `the attestation does not verify: ${refused.message}`,
    );
  writeFileSync(written.manifestFile, `${JSON.stringify(attested, null, 2)}\n`);
  return manifestHashOf(attested);
}

/** What the two stages came to. */
export interface BuildStages {
  readonly stages: readonly {
    readonly stage: string;
    readonly status: "passed" | "failed";
    readonly exitCode: number;
  }[];
  readonly stop?: Stop;
  readonly said?: string;
}

/** Whether the trigger builds, and whether it attests: where `gates.yaml` declares a `build:`, a protected trigger builds, and one that lists `attest:` builds and attests. */
function asksOf(
  trigger: Trigger,
  policy: GatesPolicy,
): { readonly build: boolean; readonly attest: boolean } {
  const attest = policy.gates?.[trigger]?.attest !== undefined;
  const isProtected = trigger === "protected" || trigger === "release";
  return { build: policy.build !== undefined && (attest || isProtected), attest };
}

/** Where the attester's key is missing: a usage error, not a failed gate. */
const missingKey = (): CliError =>
  new CliError(
    "usage",
    "usage.option-missing",
    "the attester's key is not named: --attest-key <file> or AGBOSS_ATTESTER_KEY_PATH (CI's own key, no hardware)",
  );

/**
 * The stages the trigger asks for, where the policy declares a `build:`: `build` for a protected trigger or
 * wherever an attestation is asked, `attest` where `gates.<trigger>.attest` names profiles.
 */
export async function buildStages(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  provenance?: PackageProvenance,
): Promise<BuildStages> {
  const asks = asksOf(trigger, policy);
  const { build } = policy;
  if (build === undefined || !asks.build) return { stages: [] };
  const stages: { stage: string; status: "passed" | "failed"; exitCode: number }[] = [];
  let stage = "build";
  try {
    const written = await builtOf(context, trigger, policy, build, provenance);
    stages.push({ stage, status: "passed", exitCode: 0 });
    if (!asks.attest) return { stages, said: `build ${written.manifestHash}` };
    stage = "attest";
    const keyPath = attesterKeyOf(context);
    if (keyPath === undefined) throw missingKey();
    const hash = attest(context, written, keyPath);
    stages.push({ stage, status: "passed", exitCode: 0 });
    return { stages, said: `attested ${hash}` };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    stages.push({ stage, status: "failed", exitCode: EXIT_CODES[error.kind] });
    return { stages, stop: { failure: error, failedStage: stage } };
  }
}
