import type { SigningMode } from "../../trust/ledger.js";
import type { VerifiedRegistry } from "../../trust/registry.js";
import { verifyHoldoutChain, type HoldoutState, type HoldoutVerifyOptions } from "./chain.js";
import { HoldoutRefusal, HoldoutUnavailableError } from "./refusal.js";
import {
  holdoutRecordOf,
  holdoutTextToSign,
  type HoldoutPayload,
  type HoldoutRecord,
} from "./records.js";
import { HoldoutStoreError, type HoldoutStore } from "./store.js";

/**
 * Reading and extending the signed state of a store (#1468): the state is read and verified whole before anything is built on
 * it, and a record is verified in place — the chain with the new line — before it is appended, so a line that does not verify is
 * never written. A lost race for a place in the chain is read again and retried.
 */

/** What reading and extending the chain is held to. */
export interface ChainAccess {
  readonly store: HoldoutStore;
  readonly registry: VerifiedRegistry;
  readonly mode: SigningMode;
  readonly pin?: HoldoutVerifyOptions["pin"] | undefined;
  readonly requirePin?: boolean | undefined;
  /** The clock of the run: records are dated by it, and a record dated after it is refused. */
  readonly now: () => Date;
}

/** A key that signs a record's text: CI's attester, or the custodian's hardware key through `ssh-keygen`. */
export interface HoldoutSigner {
  readonly fingerprint: string;
  readonly sign: (text: string) => string | Promise<string>;
}

/** What a payload is built on: the place after the last record, and the registry and key it is signed under. */
export interface NextPlace {
  readonly seq: number;
  readonly previousRecordId: string | null;
  readonly registryGenesisHash: string;
  readonly signer: string;
  readonly timestamp: string;
}

const verifyOptions = (access: ChainAccess): HoldoutVerifyOptions => ({
  mode: access.mode,
  now: access.now(),
  pin: access.pin,
  requirePin: access.requirePin,
});

async function chainText(store: HoldoutStore): Promise<string> {
  try {
    return await store.readChain();
  } catch {
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StoreFailed });
  }
}

/** The verified chain: its text and its state; the run is refused when the chain does not verify. */
async function verifiedChain(
  access: ChainAccess,
): Promise<{ readonly text: string; readonly state: HoldoutState }> {
  const text = await chainText(access.store);
  const state = verifyHoldoutChain(text, access.registry, verifyOptions(access));
  if (!state.ok) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StateInvalid });
  return { text, state };
}

/** The verified state of the store's chain; the run is refused when the chain does not verify. */
export async function readHoldoutState(access: ChainAccess): Promise<HoldoutState> {
  return (await verifiedChain(access)).state;
}

/** How often a lost race for a place is read again before the run is refused. */
const ATTEMPTS = 5;

/** The place after the last record of a verified state. */
const placeOf = (access: ChainAccess, state: HoldoutState, signer: HoldoutSigner): NextPlace => ({
  seq: state.head === undefined ? 0 : state.head.seq + 1,
  previousRecordId: state.head?.recordId ?? null,
  // Stryker disable next-line StringLiteral: equivalent: a chain that verified has its registry's genesis hash, so the fallback is never signed
  registryGenesisHash: access.registry.genesisHash ?? "",
  signer: signer.fingerprint,
  timestamp: access.now().toISOString(),
});

/** Whether a store failure is the loss of a race for a place. */
const isLostRace = (error: unknown): boolean =>
  error instanceof HoldoutStoreError && error.reason === "conflict";

/**
 * Builds a record on the state as it is, signs it, checks the chain with it and appends it. `build` throws to refuse (a budget
 * spent since the last read, say): it runs again on every attempt.
 */
export async function appendHoldoutRecord<P extends HoldoutPayload>(
  access: ChainAccess,
  signer: HoldoutSigner,
  build: (state: HoldoutState, place: NextPlace) => P,
): Promise<{ readonly record: HoldoutRecord<P>; readonly state: HoldoutState }> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const { text, state: before } = await verifiedChain(access);
    const place = placeOf(access, before, signer);
    const payload = build(before, place);
    const record = holdoutRecordOf(payload, await signer.sign(holdoutTextToSign(payload)));
    const line = JSON.stringify(record);
    const after = verifyHoldoutChain(`${text}${line}\n`, access.registry, verifyOptions(access));
    if (!after.ok) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StateInvalid });
    try {
      await access.store.appendChain(place.seq, line);
      return { record, state: after };
    } catch (error) {
      if (!isLostRace(error))
        throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StoreFailed });
    }
  }
  throw new HoldoutUnavailableError({ reason: HoldoutRefusal.Conflict });
}
