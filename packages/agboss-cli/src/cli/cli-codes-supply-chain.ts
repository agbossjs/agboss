import type { CliCode } from "./cli-codes.js";

const rows: readonly (readonly [string, string, string?])[] = [
  [
    "supply-chain.provenance-missing",
    "an @agboss/* package of the lockfile has no verifiable npm provenance: no attestation, none in a lockfile the gate can read, an unsupported or missing lockfile, a registry that did not answer",
    "publish with provenance, or name the package in supplyChain.allowUnverifiedPackages of the signed gates.yaml, with a reason",
  ],
  [
    "supply-chain.provenance-mismatch",
    "an @agboss/* package is not what its provenance attests: other bytes than the lockfile pins, a bundle for another package, version, repository or workflow, an npm: alias, two versions, or an installed copy that differs. Evidence of tampering: no exception covers it",
    "reinstall from the lockfile (npm ci); if it persists, treat the package as compromised",
  ],
  [
    "supply-chain.unverified-local-package",
    "an @agboss/* package is a workspace, a file: link or a URL, which has no npm provenance",
    "install it from the registry, or name it in supplyChain.allowUnverifiedPackages of the signed gates.yaml, with a reason",
  ],
  [
    "supply-chain.provenance-overridden",
    "an @agboss/* package runs on a signed exception, unverified (a warning in the gate's output, the start log and the health report)",
  ],
];

/** The codes of the `supply-chain` stage of `gate run` (#1485, decision 131): exactly four, all of the project gate (exit 7). */
export const SUPPLY_CHAIN_CODES: readonly CliCode[] = rows.map(([code, means, fix]) => ({
  code,
  kind: "gate",
  means,
  ...(fix === undefined ? {} : { fix }),
}));
