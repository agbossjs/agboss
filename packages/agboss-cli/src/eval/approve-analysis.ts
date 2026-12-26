import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  APPROVAL_NAMESPACE,
  batchPayloadOf,
  deriveStates,
  findingsOfStatuses,
  lineOfBatch,
  publicKeyOfLine,
  textToSign,
  verifyLedger,
  type ChangeGroup,
  type ItemStatus,
  type ItemToSign,
  type LedgerFinding,
  type SigningMode,
  type Surface,
  type VerifiedLedger,
  type VerifiedRegistry,
} from "@agboss/core/internal";
import { requiredText, textOption, type CommandContext, trustedEnvOf } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { humanTouchError } from "../cli/human-touch.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";
import { baseRefOf, hasBaselineOf } from "./baseline-presence.js";

export { hasBaselineIn } from "./baseline-presence.js";
import { collectSurfaces, type CollectedSurfaces } from "./surfaces-cli.js";
import type { SourceProblem } from "./source-digest/static-digests.js";
import type { IntentFiles } from "./intent-files.js";
import { readTrust, type TrustState } from "./trust-store.js";

/**
 * What `eval review | approve | deprecate` share (#1467): the surfaces, the trust files and every item's
 * derived state; the refusal where nobody can touch a hardware key; and signing a batch — verified against
 * the registry before a line is written.
 */

/** The ledger of a project that has none: no batch, no record, so every item waits. */
export const emptyLedgerOf = (mode: SigningMode): VerifiedLedger =>
  verifyLedger(
    "",
    {
      // Stryker disable next-line ArrayDeclaration: equivalent: no text is verified, so no record of the registry is read
      records: [],
      genesisHash: undefined,
      signers: new Map(),
      // Stryker disable next-line ArrayDeclaration: equivalent: a finding with no severity is no error of the registry, and no text is verified
      findings: [],
    },
    mode,
  );

/** An item of a `--suite` selection: its case, its policy; the judges and the project's policy go with every selection. */
export const inSuite = (itemId: string, suite: string): boolean =>
  itemId === `suite-policy:${suite}` || itemId.startsWith(`case:${suite}/`);

export interface Analysis {
  readonly root: string;
  readonly surfaces: ReadonlyMap<string, Surface>;
  readonly trust: TrustState;
  readonly statuses: readonly ItemStatus[];
  readonly findings: readonly LedgerFinding[];
  /** Where each suite's file is, by its name: its drafts file (#870) is beside it. */
  readonly suiteFiles: ReadonlyMap<string, string>;
  /** The cohorts of each case by its item id: what `--tag` selects by. */
  readonly cohorts: ReadonlyMap<string, readonly string[]>;
  /** The nodes each case and suite policy runs by its item id (#1589). */
  readonly nodes: ReadonlyMap<string, readonly string[]>;
  /** The intent change files (#1449): items of the ledger, and the problems of those that do not read. */
  readonly intentFiles: IntentFiles;
  /** What a baseline records of the project's policy and the application a workflow suite runs on (#863), for the attribution of a failed case (#1449). */
  readonly projectPolicy: string;
  readonly applicationDigestOf: () => string | undefined;
  /** The identity of the node a suite of one node runs (decision 145). */
  readonly targetIdentityOf: CollectedSurfaces["targetIdentityOf"];
  /** What the static source analysis could not vouch for (#1467). */
  readonly sourceProblems: readonly SourceProblem[];
}

/**
 * Whether the project has a baseline yet (decision 100): any `<suite>.baseline.json` in the baselines folder
 * (`--baseline-dir`, else `eval-suites/baselines`) or on the base branch `--base <ref>` names (decisions 39
 * and 93). Until one is saved an unsigned item counts with a notice (Day 0); after it, it is an error.
 */
export const projectHasBaseline = (context: CommandContext, command = "eval review"): boolean =>
  hasBaselineOf(context, baseRefOf(context, command));

/** The surfaces, the trust files and every item's derived state; with `--suite` only that suite's items and what it uses. */
export async function analyse(
  context: CommandContext,
  command = "eval review",
  options: { readonly withSourceProblems?: boolean } = {},
): Promise<Analysis> {
  const suite = textOption(context.values, "suite");
  const {
    surfaces,
    root,
    suiteFiles,
    cohorts,
    nodes,
    intentFiles,
    projectPolicy,
    applicationDigestOf,
    targetIdentityOf,
    sourceProblems,
  } = await collectSurfaces(context, {
    withPolicy: true,
    withIntents: true,
    suite,
    ...(options.withSourceProblems === false ? { withSourceProblems: false } : {}),
  });
  const trust = readTrust(context, root);
  const statuses = deriveStates(
    trust.ledger ?? emptyLedgerOf(trust.mode),
    [...surfaces.values()].map((one) => ({
      itemId: one.itemId,
      hash: one.hash,
      sourceDigest: one.sourceDigest,
    })),
  ).filter((one) => suite === undefined || surfaces.has(one.itemId) || inSuite(one.itemId, suite));
  return {
    root,
    surfaces,
    trust,
    statuses,
    findings: findingsOfStatuses(statuses, { hasBaseline: projectHasBaseline(context, command) }),
    suiteFiles,
    cohorts,
    nodes,
    intentFiles,
    projectPolicy,
    applicationDigestOf,
    targetIdentityOf,
    sourceProblems,
  };
}

export const NEEDS_SIGNING =
  "signing is not initialized: run `agboss signers init --key <your key>` once, so approvals have a registry to be checked against";

/** The verified registry; a project with none, or one that does not verify, signs nothing. */
export function requireRegistry(trust: TrustState, command: string): VerifiedRegistry {
  if (trust.registry === undefined)
    throw new CliError(
      "language",
      "eval.signing-not-initialized",
      `agboss ${command}: ${NEEDS_SIGNING}`,
    );
  const broken = trust.registry.findings.find((one) => one.severity === "error");
  if (broken !== undefined)
    throw new CliError("language", "eval.registry-invalid", `agboss ${command}: ${broken.message}`);
  return trust.registry;
}

/** What an agent in a shell cannot do: touch a hardware key. */
export function requireHuman(
  context: CommandContext,
  trust: TrustState,
  command: string,
  next: string,
): void {
  if (trust.mode !== "hardware" || context.io.stdinIsTTY === true) return;
  throw humanTouchError(command, next);
}

export const describeGroup = (group: ChangeGroup): string =>
  `${String(group.count)} × ${group.itemKind}: ${group.kind}`;

const withNewline = (text: string): string => (text === "" || text.endsWith("\n") ? "" : "\n");

/** Signs `items` as one batch with the key at `--key`, verifies the result and appends it; returns the batch id. */
export function signAndAppend(
  context: CommandContext,
  found: Analysis,
  registry: VerifiedRegistry,
  items: readonly ItemToSign[],
  command: string,
): string {
  const keyPath = requiredText(context.values, "key");
  const key = keyPath === "" ? undefined : publicKeyOfLine(publicKeyTextOf(keyPath));
  if (key === undefined)
    throw usageError(
      command,
      "usage.missing-argument",
      "--key <path> names the signing key: an Ed25519 or ECDSA P-256 key, a FIDO2 sk- key included",
    );
  const payload = batchPayloadOf(
    registry.genesisHash ?? "",
    key.fingerprint,
    new Date().toISOString(),
    items,
  );
  const signature = signWithSshKeygen(
    keyPath,
    APPROVAL_NAMESPACE,
    textToSign(payload),
    trustedEnvOf(context.io),
  );
  const line = `${withNewline(found.trust.ledgerText)}${lineOfBatch(payload, signature)}\n`;
  const after = verifyLedger(`${found.trust.ledgerText}${line}`, registry, found.trust.mode);
  if (!payload.entries.every((entry) => after.records.has(entry.recordId)))
    throw new CliError(
      "usage",
      "usage.signing-rejected",
      `agboss ${command}: the signature does not verify against the registry (${after.findings.map((one) => one.message).join("; ") || "no registered approver holds this key"}) — nothing was written`,
    );
  mkdirSync(dirname(found.trust.paths.ledger), { recursive: true });
  appendFileSync(found.trust.paths.ledger, line);
  return payload.batchId;
}
