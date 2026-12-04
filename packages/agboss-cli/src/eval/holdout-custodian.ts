import {
  HOLDOUT_NAMESPACE,
  HoldoutRefusal,
  HoldoutUnavailableError,
  parseHoldoutReference,
  publicKeyOfLine,
  SignerRole,
  signedBundleOf,
  type ChainAccess,
  type HoldoutBundle,
  type HoldoutSigner,
  type SuiteState,
} from "@agboss/core/internal";
import { trustedEnvOf, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { humanTouchError } from "../cli/human-touch.js";
import { unavailableOf } from "./holdout-access.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";

/**
 * What `agboss holdout burn` and `rotate` share (#1468, decision 127): the refusal where nobody can hold the custodian's key, the
 * custodian a key file is, and the set of a suite that is in force and newest, as stored and as the custodian signed it.
 */

/** An agent in a shell cannot hold the custodian's key: stop at once, with the command to hand to a person. */
export function requireTerminal(context: CommandContext, command: string, next: string): void {
  if (context.io.stdinIsTTY !== true) throw humanTouchError(command, next);
}

/** The custodian signer of the key at `keyPath`: a custodian of the registry that is active. */
export function custodianOf(
  context: CommandContext,
  access: ChainAccess,
  keyPath: string,
): HoldoutSigner {
  const fingerprint = publicKeyOfLine(publicKeyTextOf(keyPath))?.fingerprint;
  const held = [...access.registry.signers.values()].find(
    (one) => one.key.fingerprint === fingerprint,
  );
  if (fingerprint === undefined || held?.role !== SignerRole.Custodian || held.status !== "active")
    throw usageError(
      "holdout",
      "usage.option-value",
      "--key is not an active custodian of the signers' registry: agboss signers add --role custodian",
    );
  return {
    fingerprint,
    sign: (text) => signWithSshKeygen(keyPath, HOLDOUT_NAMESPACE, text, trustedEnvOf(context.io)),
  };
}

/** The set of the suite that is in force and newest, held to its digest and to what the custodian signed. */
export async function latestSetOf(access: ChainAccess, suite: SuiteState): Promise<HoldoutBundle> {
  const reference = parseHoldoutReference(suite.latestReference);
  const signed = suite.sets.get(suite.latestReference);
  let text: string | undefined;
  try {
    text = reference === undefined ? undefined : await access.store.readBundle(reference.digest);
  } catch {
    text = undefined;
  }
  const bundle =
    reference === undefined || signed === undefined
      ? undefined
      : signedBundleOf(text, reference.digest, signed);
  if (bundle === undefined)
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.BundleInvalid }));
  return bundle;
}
