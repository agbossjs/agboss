import {
  ChangeKind,
  deriveStates,
  headsOf,
  ledgerFinding,
  LedgerCode,
  findingsOfStatuses,
  intentFindings,
  type LedgerFinding,
  type Surface,
  type VerifiedLedger,
} from "@agboss/core/internal";
import type { CommandContext } from "../cli/context.js";
import { readIntentFiles } from "./intent-files.js";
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

/** The items of one suite: its policy, its cases that ran (`ran` holds the ids of this suite's cases only), its judges. */
const isOfSuite = (itemId: string, suite: string, ran: ReadonlySet<string>): boolean =>
  itemId === `suite-policy:${suite}` || itemId.startsWith("judge:") || ran.has(itemId);

/**
 * What the ledger says of the suite's baseline item (`baseline:<suite>`, which holds waivers only): a fork, a head a
 * revoked key signed, and a head that is not a waiver are findings, never a silent skip.
 */
export function baselineItemFindings(ledger: VerifiedLedger, suite: string): LedgerFinding[] {
  const itemId = `baseline:${suite}`;
  const heads = headsOf(ledger.records).get(itemId) ?? [];
  const where = { itemId };
  return [
    ...(heads.length > 1
      ? [
          ledgerFinding(
            LedgerCode.Forked,
            `${itemId} has ${String(heads.length)} approval heads: one signature that names them all closes it`,
            where,
          ),
        ]
      : []),
    ...heads.flatMap((head) => [
      ...(head.signer.status === "revoked"
        ? [
            ledgerFinding(
              LedgerCode.Revoked,
              `${itemId}: record ${head.entry.recordId} was signed by a key since revoked: its waiver is void until a live approver signs it again`,
              { ...where, recordId: head.entry.recordId },
            ),
          ]
        : []),
      ...(head.entry.changeKind === ChangeKind.Waiver
        ? []
        : [
            ledgerFinding(
              LedgerCode.Stale,
              `${itemId}: record ${head.entry.recordId} is not a waiver: a baseline item holds waivers only`,
              { ...where, recordId: head.entry.recordId },
            ),
          ]),
    ]),
  ];
}

/** What the intent rules (#1449) find in the suite's own items: a change of what is right signed with no approved intent change over it holds the baseline like an unsigned item. */
function intentFindingsOf(
  ledger: VerifiedLedger,
  root: string,
  suite: string,
): readonly LedgerFinding[] {
  const own = (itemId: string | undefined): boolean =>
    itemId !== undefined &&
    (itemId === `suite-policy:${suite}` || itemId.startsWith(`case:${suite}/`));
  return intentFindings({ ledger, intents: readIntentFiles(root).intents }).filter((one) =>
    own(one.itemId),
  );
}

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
    .map((one) => ({
      itemId: one.itemId,
      hash: one.hash,
      ...(one.sourceDigest === undefined ? {} : { sourceDigest: one.sourceDigest }),
    }));
  const statuses = deriveStates(trust.ledger, current).filter(
    (one) => isOfSuite(one.itemId, suite.name, ran) || one.itemId.startsWith(`case:${suite.name}/`),
  );
  const found: readonly LedgerFinding[] = [
    ...trust.ledger.findings,
    ...baselineItemFindings(trust.ledger, suite.name),
    ...findingsOfStatuses(statuses, { hasBaseline: suite.hasBaseline }),
    ...intentFindingsOf(trust.ledger, root, suite.name),
  ];
  return {
    blocking: found.filter((one) => one.severity === "error").map((one) => one.message),
    notes: found.filter((one) => one.severity === "warning").map((one) => one.message),
    ledger: trust.ledger,
  };
}
