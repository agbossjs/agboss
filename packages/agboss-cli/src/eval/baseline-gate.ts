import {
  deriveStates,
  findingsOfStatuses,
  type LedgerFinding,
  type Surface,
  type VerifiedLedger,
} from "@agboss/core/internal";
import type { CommandContext } from "../cli/context.js";
import { readTrust } from "./trust-store.js";

/**
 * What the ledger says of the surfaces a baseline is saved over (#864, #1466, #1467): an item that was approved
 * and changed since (`stale`), one removed with no retirement (`orphaned`), one signed on two branches
 * (`forked`), one nobody signed once the project has a baseline (`unsigned`) keeps `--save-baseline` from
 * writing — the run measured what is not approved, so the baseline would bind a gate to it. A project that has
 * no signers registry has signed nothing yet: its surfaces are not checked, and the run says so.
 */

/** What the gate found: what blocks a save, what is only worth saying, and the ledger the waivers are read from. */
export interface TrustGate {
  readonly blocking: readonly string[];
  readonly notes: readonly string[];
  readonly ledger: VerifiedLedger | undefined;
}

const NO_REGISTRY =
  "the project has no signers registry (signers.jsonl): nothing is signed yet, so the surfaces of this baseline were not checked against approvals";

/** The items of one suite: its policy, its cases that ran, its judges. */
const isOfSuite = (itemId: string, suite: string, ran: ReadonlySet<string>): boolean =>
  itemId === `suite-policy:${suite}` ||
  itemId.startsWith("judge:") ||
  (itemId.startsWith(`case:${suite}/`) && ran.has(itemId));

/** The gate of a suite's surfaces, from the trust files of the project at `root`. */
export function trustGateOf(
  context: CommandContext,
  root: string,
  suite: {
    readonly name: string;
    readonly surfaces: ReadonlyMap<string, Surface>;
    readonly ran: readonly string[];
    readonly hasBaseline: boolean;
  },
): TrustGate {
  const trust = readTrust(context, root);
  if (trust.registry === undefined || trust.ledger === undefined)
    return { blocking: [], notes: [NO_REGISTRY], ledger: undefined };
  const ran = new Set(suite.ran.map((name) => `case:${suite.name}/${name}`));
  const current = [...suite.surfaces.values()]
    .filter((one) => isOfSuite(one.itemId, suite.name, ran))
    .map((one) => ({ itemId: one.itemId, hash: one.hash }));
  const statuses = deriveStates(trust.ledger, current).filter(
    (one) => isOfSuite(one.itemId, suite.name, ran) || one.itemId.startsWith(`case:${suite.name}/`),
  );
  const found: readonly LedgerFinding[] = [
    ...trust.ledger.findings,
    ...findingsOfStatuses(statuses, { hasBaseline: suite.hasBaseline }),
  ];
  return {
    blocking: found.filter((one) => one.severity === "error").map((one) => one.message),
    notes: found.filter((one) => one.severity === "warning").map((one) => one.message),
    ledger: trust.ledger,
  };
}
