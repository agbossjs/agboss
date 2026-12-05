import { SignerRole, type RegisteredSigner, type VerifiedRegistry } from "../../trust/registry.js";
import type { SigningMode } from "../../trust/ledger.js";
import { verifySshsig } from "../../trust/sshsig.js";
import { finding, HoldoutCode, type HoldoutFinding } from "./chain-state.js";
import {
  HOLDOUT_NAMESPACE,
  holdoutPayloadOf,
  holdoutRecordIdOf,
  holdoutSignedTextOf,
  type HoldoutRecord,
} from "./records.js";

/**
 * What ties a record to the chain and to the registry (#1468): its place and time, and the key that signed it — held to the
 * role of its kind, to the key's own state (a retired key only before it was retired, a revoked one never) and, for the custodian
 * under a hardware policy, to a hardware key with the touch.
 */

/** What a verification is held to besides the chain's own links. */
export interface HoldoutVerifyOptions {
  /** The signature level in force: under `hardware` a custodian's record needs a hardware key and its touch. */
  readonly mode: SigningMode;
  /** `AGBOSS_HOLDOUT_CHECKPOINT`: the chain must reach this sequence number with this record id. */
  readonly pin?: { readonly minimumSequence: number; readonly minimumHead: string } | undefined;
  /** CI: a chain with no pin can be cut back to an older state (a budget reset), so it does not count. */
  readonly requirePin?: boolean | undefined;
  /** The clock of the run: a record dated after it (and a little slack) is refused. */
  readonly now: Date;
}

/** How far a record's time may run ahead of the verifier's clock. */
const SLACK_MS = 5 * 60 * 1000;

/** The instant of an ISO time in its canonical form only: another spelling of one instant would be two ways to write one month. */
const isoOf = (text: string): number | undefined => {
  const at = Date.parse(text);
  return Number.isFinite(at) && new Date(at).toISOString() === text ? at : undefined;
};

/** The registry signer holding a key, by fingerprint. */
const signerOf = (registry: VerifiedRegistry, fingerprint: string): RegisteredSigner | undefined =>
  [...registry.signers.values()].find((one) => one.key.fingerprint === fingerprint);

/** The finding for a signer in the wrong role or no longer one; undefined when it is the right signer. */
function signerProblem(
  record: HoldoutRecord,
  signer: RegisteredSigner,
  options: HoldoutVerifyOptions,
): HoldoutFinding | undefined {
  const role = record.kind === "query" ? SignerRole.Attester : SignerRole.Custodian;
  if (signer.role !== role)
    return finding(
      HoldoutCode.WrongRole,
      `a ${record.kind} record is signed by a ${role}`,
      record.seq,
    );
  if (signer.status === "active") return undefined;
  // a retired key's records are the ones the pinned head already covers: a time the signer writes itself binds nothing, a place in the
  // pinned chain does; a revoked key is refused anywhere
  if (
    signer.status === "retired" &&
    options.pin !== undefined &&
    record.seq <= options.pin.minimumSequence
  )
    return undefined;
  return finding(
    signer.status === "retired" ? HoldoutCode.SignerRetired : HoldoutCode.SignerInactive,
    signer.status === "retired"
      ? "signed by a retired key past the pinned head: only the records the pin covers are its"
      : "signed by a key that is revoked",
    record.seq,
  );
}

/** What is wrong with a record's signer and signature; undefined when it is the right key's, in the right role, validly. */
export function signatureProblem(
  record: HoldoutRecord,
  registry: VerifiedRegistry,
  options: HoldoutVerifyOptions,
): HoldoutFinding | undefined {
  const signer = signerOf(registry, record.signer);
  if (signer === undefined)
    return finding(
      HoldoutCode.UnknownSigner,
      "signed by a key no registered signer holds",
      record.seq,
    );
  const wrong = signerProblem(record, signer, options);
  if (wrong !== undefined) return wrong;
  const isHardware = options.mode === "hardware" && record.kind !== "query";
  if (isHardware && !signer.key.hardware)
    return finding(
      HoldoutCode.SignatureLevel,
      "the custodian signed with a software key; the policy requires a hardware key",
      record.seq,
    );
  const checked = verifySshsig(record.signature, holdoutSignedTextOf(record), {
    namespace: HOLDOUT_NAMESPACE,
    requireUserPresence: isHardware,
  });
  return checked.ok && checked.key.fingerprint === record.signer
    ? undefined
    : finding(HoldoutCode.Signature, "the signature does not verify", record.seq);
}

/** What is wrong with a record's place in the chain and its registry. */
function placeProblem(
  record: HoldoutRecord,
  before: HoldoutRecord | undefined,
  registry: VerifiedRegistry,
): HoldoutFinding | undefined {
  if (record.seq !== (before === undefined ? 0 : before.seq + 1))
    return finding(HoldoutCode.Sequence, "the sequence numbers are not 0, 1, 2 …", record.seq);
  if (record.previousRecordId !== (before?.recordId ?? null))
    return finding(HoldoutCode.Chain, "the record does not follow the one before it", record.seq);
  if (record.recordId !== holdoutRecordIdOf(holdoutPayloadOf(record)))
    return finding(
      HoldoutCode.RecordId,
      "the record id is not the one its content gives",
      record.seq,
    );
  return record.registryGenesisHash === registry.genesisHash
    ? undefined
    : finding(HoldoutCode.Registry, "the record is bound to another registry", record.seq);
}

/** What is wrong with a record's time: no ISO time, in the future, or before the record before. */
function timeProblem(
  record: HoldoutRecord,
  before: HoldoutRecord | undefined,
  now: Date,
): HoldoutFinding | undefined {
  const at = isoOf(record.timestamp);
  if (at === undefined || at > now.getTime() + SLACK_MS)
    return finding(
      HoldoutCode.Time,
      "the time is not an ISO time, or is in the future",
      record.seq,
    );
  // the record before verified, so its time is an ISO time; with none before there is no time to run back from
  const previous = before === undefined ? at : Date.parse(before.timestamp);
  return at < previous ? finding(HoldoutCode.Time, "the time runs back", record.seq) : undefined;
}

/** What is wrong with a record's place and time in the chain. */
export function linkProblem(
  record: HoldoutRecord,
  before: HoldoutRecord | undefined,
  registry: VerifiedRegistry,
  options: HoldoutVerifyOptions,
): HoldoutFinding | undefined {
  return placeProblem(record, before, registry) ?? timeProblem(record, before, options.now);
}
