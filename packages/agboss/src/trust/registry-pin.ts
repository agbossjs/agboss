import { report, type Chain } from "./registry-chain.js";
import { registryFinding, RegistryCode, type RegistryPin } from "./registry.js";

/** The pin of a registry (#1467): the first record is the pinned root, and the chain reaches the pinned sequence. */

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

/** The rollback check: the chain reaches the pinned sequence, and the pinned sequence is a whole number. */
function checkMinimum(chain: Chain, minimum: number | undefined): void {
  if (minimum === undefined) return;
  const last = chain.records.at(-1)?.seq;
  if (!Number.isSafeInteger(minimum) || minimum < 0)
    chain.findings.push(
      registryFinding(
        RegistryCode.Rollback,
        "the pinned minimum sequence is not a whole number (AGBOSS_SIGNERS_MINIMUM_SEQUENCE): the rollback check cannot run, so no approval counts",
      ),
    );
  else if ((last ?? -1) < minimum)
    chain.findings.push(
      registryFinding(
        RegistryCode.Rollback,
        `the registry ends at sequence ${String(last ?? -1)}, below the pinned minimum ${String(minimum)}`,
        last,
      ),
    );
}

/** Checks a chain against its pin. */
export function checkPin(chain: Chain, pin: RegistryPin): void {
  checkRoot(chain, pin);
  checkMinimum(chain, pin.minimumSequence);
}
