import { report, type Chain } from "./registry-chain.js";
import {
  registryFinding,
  registryRecordHash,
  RegistryCode,
  type RegistryFinding,
  type RegistryPin,
} from "./registry.js";

/** The pin of a registry (#1467): the first record is the pinned root, and the chain reaches the pinned sequence. */

/**
 * `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>` (decision 111): the sequence and the hash of the record at it, one value so the
 * two can never be pinned apart. Text of another shape (an unset-looking empty value, `5x:...`, a short hash) is no checkpoint:
 * the sequence is NaN and the head matches no record, so the registry fails closed instead of skipping the check.
 */
export function checkpointOf(text: string): {
  readonly minimumSequence: number;
  readonly minimumHead: string;
} {
  const found = /^(\d{1,15}):([0-9a-f]{64})$/.exec(text);
  return found === null
    ? { minimumSequence: Number.NaN, minimumHead: "malformed" }
    : { minimumSequence: Number(found[1]), minimumHead: found[2] ?? "malformed" };
}

/** The root: pinned and the one the registry starts with. */
function checkRoot(chain: Chain, pin: RegistryPin): void {
  if (pin.genesisHash === chain.genesisHash) return;
  if (pin.genesisHash !== undefined) {
    report(
      chain,
      RegistryCode.RootMismatch,
      `the registry's first record (${chain.genesisHash}) is not the pinned root (${pin.genesisHash})`,
      0,
    );
    return;
  }
  const required = pin.requirePin === true;
  chain.findings.push(
    registryFinding(
      RegistryCode.Unpinned,
      required
        ? "the registry's first record is pinned nowhere (AGBOSS_SIGNERS_ROOT) and this run requires a pin (CI): no approval counts"
        : "the registry's first record is pinned nowhere (AGBOSS_SIGNERS_ROOT): a registry rewritten whole cannot be told from the original",
      undefined,
      required ? "error" : "warning",
    ),
  );
}

const rollback = (chain: Chain, message: string, at?: number): void => {
  chain.findings.push(registryFinding(RegistryCode.Rollback, message, at));
};

/** No minimum sequence is pinned: that is an error where a head is pinned alone, or where the run requires the pin. */
function checkNoMinimum(chain: Chain, pin: RegistryPin): void {
  if (pin.minimumHead !== undefined)
    rollback(
      chain,
      "a pinned head names no minimum sequence: the rollback check cannot run, so no approval counts",
    );
  else if (pin.requirePin === true && pin.genesisHash !== undefined)
    rollback(
      chain,
      "the root is pinned without a checkpoint (AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>) and this run requires one: a rolled-back registry cannot be told, so no approval counts",
    );
}

/** The record at the pinned sequence is the pinned one: a fork from an earlier record, extended to the same length, is another chain. */
function checkHead(chain: Chain, pin: RegistryPin, minimum: number): void {
  const { minimumHead: head } = pin;
  const record = chain.records[minimum];
  if (head === undefined) {
    if (pin.requirePin === true)
      rollback(
        chain,
        "the minimum sequence is pinned without the hash of its record and this run requires one: a forked registry cannot be told, so no approval counts",
      );
  } else if (record === undefined || registryRecordHash(record) !== head)
    rollback(
      chain,
      `the record at the pinned sequence ${String(minimum)} is not the pinned head (AGBOSS_SIGNERS_CHECKPOINT): the registry is a fork of the pinned one`,
      minimum,
    );
}

/** The rollback check: the pinned sequence is a whole number, the chain reaches it, and the record at it is the pinned head. */
function checkMinimum(chain: Chain, pin: RegistryPin): void {
  const minimum = pin.minimumSequence;
  if (minimum === undefined) {
    checkNoMinimum(chain, pin);
    return;
  }
  const last = chain.records.at(-1)?.seq;
  if (!Number.isSafeInteger(minimum) || minimum < 0)
    rollback(
      chain,
      "the pinned checkpoint is not <seq>:<recordHash> (AGBOSS_SIGNERS_CHECKPOINT): the rollback check cannot run, so no approval counts",
    );
  else if ((last ?? -1) < minimum)
    rollback(
      chain,
      `the registry ends at sequence ${String(last ?? -1)}, below the pinned minimum ${String(minimum)}`,
      last,
    );
  else checkHead(chain, pin, minimum);
}

/** Checks a chain against its pin. */
export function checkPin(chain: Chain, pin: RegistryPin): void {
  checkRoot(chain, pin);
  checkMinimum(chain, pin);
}

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * The base branch's registry against this branch's (#1467): a registry is a chain a branch only extends, so the
 * base's lines are the first lines of the current one, in order. A key the base retired cannot fork the chain
 * from an earlier record and so erase its retirement.
 */
export function registryNotExtendedFindings(
  baseText: string,
  currentText: string,
): readonly RegistryFinding[] {
  const current = linesOf(currentText);
  const at = linesOf(baseText).findIndex((line, index) => current[index] !== line);
  return at < 0
    ? []
    : [
        registryFinding(
          RegistryCode.NotAppended,
          `the registry of the base branch is not a prefix of this branch's: its record ${String(at)} is missing or changed, a branch only appends`,
          at,
        ),
      ];
}
