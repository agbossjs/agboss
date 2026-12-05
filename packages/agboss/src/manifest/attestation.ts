import type { KeyObject } from "node:crypto";
import { canonicalJson } from "../trust/canonical.js";
import { SignerRole, type VerifiedRegistry } from "../trust/registry.js";
import { signSshsig, verifySshsig } from "../trust/sshsig.js";
import type { SshPublicKey } from "../trust/ssh-key.js";
import { BuildCode, type BuildProblem } from "./build-error.js";
import { manifestHashOf } from "./manifest-hash.js";
import {
  BUILD_ATTESTATION_NAMESPACE,
  type BuildAttestation,
  type BuildManifest,
  type BuildManifestBody,
} from "./manifest-types.js";

/**
 * The attestation of a build (#1461, ADR-0038 point 6): the attester's SSHSIG, in its own namespace, over the
 * manifest's hash and the registry it is bound to. Verification is `node:crypto` alone — no `ssh-keygen`, no
 * network — so an attested build restarts anywhere, after its key was retired.
 */

/** What the attester signs. */
export const attestationPayloadOf = (
  manifestHash: string,
  registryGenesisHash: string,
  registrySequence: number,
): string => canonicalJson({ manifestHash, registryGenesisHash, registrySequence });

/** Signs a manifest with a software attester key (CI's own). A hardware key signs through `ssh-keygen`. */
export function attestationOf(
  manifest: BuildManifest | BuildManifestBody,
  key: { readonly privateKey: KeyObject; readonly publicKey: SshPublicKey },
  registry: { readonly genesisHash: string; readonly sequence: number },
): BuildAttestation {
  return {
    signer: key.publicKey.fingerprint,
    registryGenesisHash: registry.genesisHash,
    registrySequence: registry.sequence,
    signature: signSshsig(
      key.privateKey,
      key.publicKey,
      attestationPayloadOf(manifestHashOf(manifest), registry.genesisHash, registry.sequence),
      BUILD_ATTESTATION_NAMESPACE,
    ),
  };
}

const problem = (code: BuildCode, message: string): BuildProblem => ({ code, message });

/** The attestation's declared registry sequence lies between its signer's own addition and the registry's head. */
export function sequenceProblemOf(
  attestation: Pick<BuildAttestation, "registrySequence">,
  signer: { readonly id: string },
  registry: VerifiedRegistry,
): BuildProblem | undefined {
  const added = registry.records.find(
    (one) => (one.op === "add" || one.op === "genesis") && one.signer.id === signer.id,
  )?.seq;
  // a signer never added, or no record at all: no sequence lies between them
  const first = added ?? Number.POSITIVE_INFINITY;
  const last = registry.records.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
  const at = attestation.registrySequence;
  return Number.isSafeInteger(at) && at >= first && at <= last
    ? undefined
    : problem(
        BuildCode.AttestationInvalid,
        "the attestation names a registry sequence its signer did not exist at, or one beyond the registry",
      );
}

/** A retired attester's earlier attestations stay valid (a rotation); those made after its retirement do not. */
export function retiredProblemOf(
  attestation: Pick<BuildAttestation, "registrySequence">,
  signer: { readonly id: string; readonly status: string },
  registry: VerifiedRegistry,
): BuildProblem | undefined {
  if (signer.status !== "retired") return undefined;
  const at = registry.records.find(
    (one) => one.op === "retire" && one.signer.id === signer.id,
  )?.seq;
  // a key said to be retired by no record has no cutoff: none of its attestations count
  const cutoff = at ?? Number.NEGATIVE_INFINITY;
  return attestation.registrySequence < cutoff
    ? undefined
    : problem(
        BuildCode.AttestationInvalid,
        `${signer.id}'s key was retired before this attestation was made`,
      );
}

/** Why the manifest's attestation does not count; none when it does. */
export function attestationProblemOf(
  manifest: BuildManifest,
  registry: VerifiedRegistry,
): BuildProblem | undefined {
  const { attestation } = manifest;
  if (attestation === undefined)
    return problem(BuildCode.NotAttested, "the manifest carries no attestation");
  if (attestation.registryGenesisHash !== registry.genesisHash)
    return problem(BuildCode.AttestationInvalid, "the attestation is bound to another registry");
  const signer = [...registry.signers.values()].find(
    (one) => one.key.fingerprint === attestation.signer,
  );
  if (signer === undefined)
    return problem(
      BuildCode.AttestationInvalid,
      "the attestation is signed by a key no registered signer holds",
    );
  if (signer.role !== SignerRole.Attester)
    return problem(BuildCode.AttestationInvalid, `${signer.id} is not an attester`);
  if (signer.status === "revoked")
    return problem(BuildCode.AttestationInvalid, `${signer.id}'s key is revoked`);
  const bound = sequenceProblemOf(attestation, signer, registry);
  if (bound !== undefined) return bound;
  const retired = retiredProblemOf(attestation, signer, registry);
  if (retired !== undefined) return retired;
  const checked = verifySshsig(
    attestation.signature,
    attestationPayloadOf(
      manifestHashOf(manifest),
      attestation.registryGenesisHash,
      attestation.registrySequence,
    ),
    { namespace: BUILD_ATTESTATION_NAMESPACE },
  );
  return checked.ok && checked.key.fingerprint === attestation.signer
    ? undefined
    : problem(BuildCode.AttestationInvalid, "the attestation's signature does not verify");
}
