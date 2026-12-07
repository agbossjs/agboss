import { lstatSync, mkdirSync, renameSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import {
  HoldoutRefusal,
  HoldoutUnavailableError,
  signedBundleOf,
  verifyHoldoutChain,
  type ChainAccess,
  type HoldoutBundle,
  type HoldoutState,
  type SuiteState,
} from "@agboss/core/internal";
import { CliError, usageError } from "../cli/errors.js";
import { unavailableOf } from "./holdout-access.js";
import { unverifiedSetsMessage, unverifiedStateMessage } from "./holdout-status.js";
import type { PlannedHoldout } from "./migrate-cases-holdout-report.js";
import { MIGRATE_COMMAND } from "./migrate-cases-types.js";

/**
 * Verified holdout store reads, `--out` destination validation, and 0600 atomic writer for
 * `agboss eval migrate-cases --holdout-only` (#1031 AC2, decisions 134 and 147, composed with #1468).
 */

export interface OutTarget {
  readonly file: string;
  readonly isYaml: boolean;
}

function isYamlPath(path: string): boolean | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".jsonl")) return false;
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return true;
  return undefined;
}

function statNotSymlink(path: string): Stats | undefined {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(path);
  } catch {
    return undefined;
  }
  if (stat.isSymbolicLink())
    throw usageError(MIGRATE_COMMAND, "usage.option-value", "--out must not be a symbolic link");
  return stat;
}

function entryInDir(dir: string, suite: string): OutTarget {
  const file = join(dir, `${suite}.jsonl`);
  statNotSymlink(file);
  return { file, isYaml: false };
}

function outTargetResolverOf(
  cwd: string,
  givenOut: string,
  [firstSuite, ...moreSuites]: readonly [string, ...string[]],
): (suite: string) => OutTarget {
  const target = resolve(cwd, givenOut);
  const stat = statNotSymlink(target);
  const isYaml = isYamlPath(givenOut);
  if (moreSuites.length > 0) {
    if (isYaml !== undefined || (stat !== undefined && !stat.isDirectory()))
      throw usageError(
        MIGRATE_COMMAND,
        "usage.option-value",
        "--out must name a directory when migrating more than one suite's holdout",
      );
    for (const suite of [firstSuite, ...moreSuites]) entryInDir(target, suite);
    return (suite: string): OutTarget => ({ file: join(target, `${suite}.jsonl`), isYaml: false });
  }
  if (stat?.isDirectory() === true) {
    const entry = entryInDir(target, firstSuite);
    return (): OutTarget => entry;
  }
  if (isYaml === undefined)
    throw usageError(
      MIGRATE_COMMAND,
      "usage.option-value",
      "--out must end in .jsonl, .yaml or .yml (or name an existing directory)",
    );
  return (): OutTarget => ({ file: target, isYaml });
}

/** Checks `--out` presence and non-emptiness before loading the application. */
export function assertOutFlag(dryRun: boolean, givenOut: string | undefined): void {
  if (!dryRun && givenOut === undefined)
    throw usageError(
      MIGRATE_COMMAND,
      "usage.missing-option",
      "option --out <file> is required with --holdout-only (or pass --dry-run)",
    );
  if (givenOut?.trim() === "")
    throw usageError(MIGRATE_COMMAND, "usage.option-value", "--out must not be empty");
}

/** Validates `--out` path against the selected pinned suites; returns the writer target resolver when writing. */
export function outPlanOf(
  cwd: string,
  dryRun: boolean,
  givenOut: string | undefined,
  suites: readonly [string, ...string[]],
): ((suite: string) => OutTarget) | undefined {
  if (givenOut === undefined) return undefined;
  const targetOf = outTargetResolverOf(cwd, givenOut, suites);
  return dryRun ? undefined : targetOf;
}

/** Writes one migrated holdout set atomically with mode 0600 (JSONL canonical lines or YAML sequence). */
export function writeHoldout(one: PlannedHoldout, target: OutTarget): string {
  const content = target.isYaml ? stringify(one.kept, { lineWidth: 0 }) : one.nextBundle.text;
  mkdirSync(dirname(target.file), { recursive: true });
  const temporary = `${target.file}.migrating`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, target.file);
  return target.file;
}

/** Verifies the external holdout store's custodian chain against `signers.jsonl` and checkpoint pin. */
export async function verifiedStateOf(access: ChainAccess): Promise<HoldoutState> {
  let text: string;
  try {
    text = await access.store.readChain();
  } catch {
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.StoreFailed }));
  }
  const state = verifyHoldoutChain(text, access.registry, {
    mode: access.mode,
    now: access.now(),
    pin: access.pin,
    requirePin: access.requirePin,
  });
  if (!state.ok)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      unverifiedStateMessage(state.findings),
      { nextCommand: "agboss holdout verify", details: { findings: state.findings } },
    );
  return state;
}

/** Loads and verifies the signed bundle pinned by `holdoutReference` for `suite` (or `oldSuite` under `--rename`). */
export async function verifiedBundleOf(
  access: ChainAccess,
  state: HoldoutState,
  suite: string,
  holdoutReference: string,
  oldSuite: string | undefined,
): Promise<HoldoutBundle> {
  const suites: ReadonlyMap<string | undefined, SuiteState> = state.suites;
  const signed =
    suites.get(suite)?.sets.get(holdoutReference) ??
    suites.get(oldSuite)?.sets.get(holdoutReference);
  if (signed === undefined)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      unverifiedSetsMessage([
        `${suite}: the pinned holdoutReference is not a set the custodian signed and left in force`,
      ]),
    );
  const digest = holdoutReference.slice(-64);
  let raw: string | undefined;
  try {
    raw = await access.store.readBundle(digest);
  } catch {
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.StoreFailed }));
  }
  const bundle = signedBundleOf(raw, digest, signed);
  if (bundle === undefined)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      unverifiedSetsMessage([`${suite}: the stored set is not the one the custodian signed`]),
    );
  return bundle;
}
