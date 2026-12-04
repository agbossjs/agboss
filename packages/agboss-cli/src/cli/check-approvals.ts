import { existsSync } from "node:fs";
import { relative } from "node:path";
import { notAppendedFindings, registryNotExtendedFindings } from "@agboss/core/internal";
import { analyse, NEEDS_SIGNING } from "../eval/approve-analysis.js";
import { baseRefOf, hasBaselineOf, textAtRef } from "../eval/baseline-presence.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { trustPathsOf } from "../eval/trust-store.js";
import { applicationPathOf } from "./application-path.js";
import type { CheckProblem } from "./check-problems.js";
import type { GateCheckTarget } from "./gate-check.js";

/**
 * The project gate's approval check (#1466, #1467, decisions 39 and 93): the signers' registry against its pin, the
 * approval ledger against the registry, every protected surface against its approval, and — with `--base <ref>` —
 * the ledger against the base branch's, which a branch may only append to. It runs where the project signs
 * (a `signers.jsonl`, an `AGBOSS_SIGNERS_ROOT`) or has a baseline on disk or on the base branch, and says nothing
 * to a project that does neither. An item nobody signed, a stale, orphaned or forked one, a registry or a ledger
 * that does not verify, is a problem of the gate (exit 7).
 */

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** A finding's message without the `[code]` it is printed after. */
const wordsOf = (message: string): string => message.replace(/^\[[^\]]*\] /, "");

/**
 * Whether the project signs, or has a baseline: the places the check holds it to its approvals. What the base
 * branch has counts too — a branch that deletes `signers.jsonl` or its ledger does not turn the gate off, it
 * fails it (the registry is then missing, which is a problem).
 */
export function isApprovalGated(target: GateCheckTarget): boolean {
  const { context } = target;
  const root = rootOf(context, applicationPathOf(context).file);
  const ref = baseRefOf(context, "gate check");
  const paths = trustPathsOf(context, root);
  return (
    existsSync(paths.signers) ||
    isSet(target.env.AGBOSS_SIGNERS_ROOT) ||
    hasBaselineOf(context, ref) ||
    (ref !== undefined &&
      [paths.signers, paths.ledger].some(
        (file) => textAtRef(context.io.cwd, ref, file) !== undefined,
      ))
  );
}

/** The problems of the registry, the ledger and the surfaces against their approvals; the base branch's ledger when `--base` names one. */
export async function approvalProblems(target: GateCheckTarget): Promise<readonly CheckProblem[]> {
  const { context } = target;
  const root = rootOf(context, applicationPathOf(context).file);
  const ref = baseRefOf(context, "gate check");
  const paths = trustPathsOf(context, root);
  const found = await analyse(context, "gate check");
  const { trust } = found;
  const shown = (file: string): string => relative(context.io.cwd, file) || file;
  if (trust.registry === undefined)
    return [
      { file: shown(paths.signers), code: "eval.signing-not-initialized", message: NEEDS_SIGNING },
    ];
  const baseText = ref === undefined ? undefined : textAtRef(context.io.cwd, ref, paths.ledger);
  // the registry is a chain a branch only extends: a retired key forking it from an earlier record is refused
  const baseRegistry = ref === undefined ? undefined : textAtRef(context.io.cwd, ref, paths.signers);
  const registryFindings = [
    ...trust.registry.findings,
    ...(baseRegistry === undefined || trust.registryText === undefined
      ? []
      : registryNotExtendedFindings(baseRegistry, trust.registryText)),
  ];
  const ledgerFindings = [
    ...(trust.ledger?.findings ?? []),
    ...found.findings,
    ...(baseText === undefined ? [] : notAppendedFindings(baseText, trust.ledgerText)),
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
