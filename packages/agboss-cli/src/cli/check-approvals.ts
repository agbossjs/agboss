import { existsSync } from "node:fs";
import { relative } from "node:path";
import {
  deriveStates,
  findingsOfStatuses,
  intentFindings,
  forkFindingsOf,
  ItemState,
  ledgerFinding,
  LedgerCode,
  notAppendedFindings,
  registryNotExtendedFindings,
  type LedgerFinding,
  type VerifiedLedger,
} from "@agboss/core/internal";
import { analyse, emptyLedgerOf, NEEDS_SIGNING } from "../eval/approve-analysis.js";
import { baseRefOf, hasBaselineOf, textAtRef } from "../eval/baseline-presence.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { contextOf } from "../eval/source-context.js";
import { policySurfaceOf } from "../eval/project-policy.js";
import { readIntentFiles, type IntentFiles } from "../eval/intent-files.js";
import { baseSuiteNodesOf } from "../eval/base-suite-nodes.js";
import { readTrust, trustPathsOf, type TrustState } from "../eval/trust-store.js";
import { applicationPathOf } from "./application-path.js";
import {
  baseNearestRootOf,
  baseProjectOf,
  baseTreeHasTrustFiles,
  baseTrustRootsOf,
  fromTop,
} from "./base-project.js";
import type { CheckProblem } from "./check-problems.js";
import {
  deferredItemsOf,
  digestsOfApplication,
  incompleteProblemsOf,
  sourceStatusesOf,
  withoutWaivedOf,
} from "./check-approvals-source.js";
import type { GateCheckTarget, GateDataTarget } from "./gate-check.js";

/**
 * The project gate's approval check (#1466, #1467, decisions 39 and 93): the signers' registry against its pin, the
 * approval ledger against the registry, every protected surface against its approval, and — with `--base <ref>` —
 * the ledger against the base branch's, which a branch may only append to. It runs where the project signs
 * (a `signers.jsonl`, an `AGBOSS_SIGNERS_ROOT`) or has a baseline on disk or on the base branch, and says nothing
 * to a project that does neither. An item nobody signed, a stale, orphaned or forked one, a registry or a ledger
 * that does not verify, is a problem of the gate (exit 7).
 */

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

// Stryker disable next-line ArrayDeclaration: equivalent: a string has no severity, so it is no error and no problem is reported
const NO_FINDINGS: readonly never[] = [];

/** A finding's message without the `[code]` it is printed after. */
export const wordsOf = (message: string): string => message.replace(/^\[[^\]]*\] /, "");

/**
 * Whether the project signs, or has a baseline: the places the check holds it to its approvals. What the base
 * branch has counts too — a branch that deletes `signers.jsonl` or its ledger does not turn the gate off, it
 * fails it (the registry is then missing, which is a problem).
 */
export function isApprovalGated(target: GateDataTarget): boolean {
  const { context } = target;
  const root = rootOf(context, applicationPathOf(context).file);
  const ref = baseRefOf(context, "gate check");
  const paths = trustPathsOf(context, root);
  return (
    // the base's own tree, not the places the head's root points at: moving the application does not turn the gate off
    (ref !== undefined && baseTreeHasTrustFiles(context.io.cwd, ref)) ||
    existsSync(paths.signers) ||
    isSet(target.env.AGBOSS_SIGNERS_ROOT) ||
    hasBaselineOf(context, ref) ||
    (ref !== undefined &&
      [paths.signers, paths.ledger].some(
        (file) => textAtRef(context.io.cwd, ref, file) !== undefined,
      ))
  );
}

/** The base names no application: the head's root must be the base's own project root, or the one folder the base keeps trust files in. */
export function unnamedBaseProblems(
  context: GateCheckTarget["context"],
  ref: string,
  headRoot: string,
): readonly CheckProblem[] {
  const roots = baseTrustRootsOf(context.io.cwd, ref);
  const own = baseNearestRootOf(context.io.cwd, ref);
  if (roots.length === 0 || (roots.includes(headRoot) && (headRoot === own || roots.length === 1)))
    return [];
  return [
    {
      file: "package.json",
      code: "eval.application-moved",
      message: `cannot determine the base branch's project (it names no application) and the project root of this branch (${headRoot || "."}) is not the base's own project root (${own || "."}) nor the only place it keeps a registry or a ledger; refusing`,
    },
  ];
}

/** A change of the application path or the project root is itself a gated policy change: it is refused, not followed. */
export function movedProjectProblems(
  context: GateCheckTarget["context"],
  ref: string | undefined,
  root: string,
  applicationFile: string,
): readonly CheckProblem[] {
  if (ref === undefined) return [];
  const base = baseProjectOf(context.io.cwd, ref);
  const now = {
    application: fromTop(context.io.cwd, applicationFile),
    root: fromTop(context.io.cwd, root),
  };
  if (base === undefined) return unnamedBaseProblems(context, ref, now.root);
  if (base.application === now.application && base.root === now.root) return [];
  return [
    {
      file: base.application,
      code: "eval.application-moved",
      message: `the base branch's application is ${base.application} (project ${base.root || "."}) and this branch's is ${now.application} (project ${now.root || "."}): moving the application or the project root changes where the approvals are read, so it needs a person's review, not a signature of this branch`,
    },
  ];
}

/** What the trust files say, as problems: the registry against its pin and the base's, the ledger against the registry and the base's; `more` are findings of the ledger the caller derived. */
export function trustProblems(
  context: GateDataTarget["context"],
  ref: string | undefined,
  paths: ReturnType<typeof trustPathsOf>,
  trust: TrustState,
  more: readonly LedgerFinding[],
): readonly CheckProblem[] {
  const shown = (file: string): string => relative(context.io.cwd, file) || file;
  if (trust.registry === undefined)
    return [
      { file: shown(paths.signers), code: "eval.signing-not-initialized", message: NEEDS_SIGNING },
    ];
  const baseText = ref === undefined ? undefined : textAtRef(context.io.cwd, ref, paths.ledger);
  // the registry is a chain a branch only extends: a retired key forking it from an earlier record is refused
  const baseRegistry =
    ref === undefined ? undefined : textAtRef(context.io.cwd, ref, paths.signers);
  const registryFindings = [
    ...trust.registry.findings,
    ...(baseRegistry === undefined || trust.registryText === undefined
      ? NO_FINDINGS
      : registryNotExtendedFindings(baseRegistry, trust.registryText)),
  ];
  const ledgerFindings = [
    ...(trust.ledger?.findings ?? NO_FINDINGS),
    ...more,
    ...(baseText === undefined ? NO_FINDINGS : notAppendedFindings(baseText, trust.ledgerText)),
  ];
  return [
    ...registryFindings
      .filter((one) => one.severity === "error")
      .map((one) => ({
        file: shown(paths.signers),
        code: one.code,
        message: wordsOf(one.message),
      })),
    ...ledgerFindings
      .filter((one) => one.severity === "error")
      .map((one) => ({ file: shown(paths.ledger), code: one.code, message: wordsOf(one.message) })),
  ];
}

/** What the intent changes say (#1449): the files that do not read, and the intent rules over the verified ledger. */
export function intentFindingsOf(
  files: IntentFiles,
  ledger: VerifiedLedger | undefined,
  fallbackNodes?: ReadonlyMap<string, readonly string[]>,
): readonly LedgerFinding[] {
  const unread = files.problems.map((one) =>
    ledgerFinding(LedgerCode.IntentInvalid, `${one.file} ${one.reason}`),
  );
  return ledger === undefined
    ? unread
    : [
        ...unread,
        ...intentFindings({
          ledger,
          intents: files.intents,
          ...(fallbackNodes === undefined ? {} : { fallbackNodes }),
        }),
      ];
}

/** The nodes the base's suites targeted, read as text: what an intent change's `scope.nodes` is checked against for a record signed before `0.1.4` (#1589). */
function fallbackNodesOf(
  context: GateDataTarget["context"],
  ref: string | undefined,
  root: string,
): ReadonlyMap<string, readonly string[]> {
  return baseSuiteNodesOf({
    cwd: context.io.cwd,
    root,
    ref,
    rootFromTop: ref === undefined ? "" : fromTop(context.io.cwd, root),
  });
}

/** The problems of the registry, the ledger and the surfaces against their approvals; the base branch's ledger when `--base` names one. */
export async function approvalProblems(target: GateCheckTarget): Promise<readonly CheckProblem[]> {
  const { context } = target;
  const root = rootOf(context, applicationPathOf(context).file);
  const ref = baseRefOf(context, "gate check");
  const paths = trustPathsOf(context, root);
  const moved = movedProjectProblems(context, ref, root, applicationPathOf(context).file);
  if (moved.length > 0) return moved;
  const found = await analyse(context, "gate check");
  return [
    ...trustProblems(context, ref, paths, found.trust, [
      ...found.findings,
      ...intentFindingsOf(
        found.intentFiles,
        found.trust.ledger,
        fallbackNodesOf(context, ref, root),
      ),
    ]),
    // the same items `gate check --pr` holds to their source digest: red there is red here, never the other way round
    ...incompleteProblemsOf(found.sourceProblems),
  ];
}

/**
 * `gate check --pr` (#1467): what the approvals say without loading a module of the tree under review — the
 * registry and the ledger against the pin, the registry and the base branch, and the project's own policy (a
 * digest of files, read as data) against its approval, and every case, suite policy and judge against the source digest its
 * approval signed (#1467: the suites' TypeScript read as text, the data files as bytes). The surface hash of the cases, suites and
 * judges is computed from the loaded suites, so it is the part `gate check` names as deferred.
 */
export function approvalDataProblems(target: GateDataTarget): Promise<readonly CheckProblem[]> {
  const { context } = target;
  const root = rootOf(context, target.applicationFile);
  const ref = baseRefOf(context, "gate check");
  const paths = trustPathsOf(context, root);
  const moved = movedProjectProblems(context, ref, root, target.applicationFile);
  if (moved.length > 0) return Promise.resolve(moved);
  const trust = readTrust(context, root);
  const policy = policySurfaceOf(root, contextOf(root, target.applicationFile));
  // the intent change files are YAML read as data, so the intent rules hold in this mode too (#1449)
  const intents = readIntentFiles(root);
  const current = [
    { itemId: policy.itemId, hash: policy.hash },
    ...[...intents.intents].map(([itemId, one]) => ({ itemId, hash: one.hash })),
  ];
  const ledger = trust.ledger ?? emptyLedgerOf(trust.mode);
  const statuses = deriveStates(ledger, current).filter(
    (one) =>
      (one.itemId === policy.itemId || one.itemId.startsWith("intent-change:")) &&
      one.state !== ItemState.Forked,
  );
  const digests = digestsOfApplication(target.applicationFile, context.io.cwd);
  const hasBaseline = hasBaselineOf(context, ref);
  const sourced = sourceStatusesOf(digests, ledger);
  target.deferrals.push(...deferredItemsOf(digests, sourced));
  return Promise.resolve([
    ...trustProblems(context, ref, paths, trust, [
      ...findingsOfStatuses([...statuses, ...withoutWaivedOf(digests, sourced)], { hasBaseline }),
      // a fork of any item, a baseline's waivers included: two branches both signed
      ...forkFindingsOf(ledger.records),
      ...intentFindingsOf(intents, trust.ledger, fallbackNodesOf(context, ref, root)),
    ]),
    ...incompleteProblemsOf(digests.problems),
  ]);
}
