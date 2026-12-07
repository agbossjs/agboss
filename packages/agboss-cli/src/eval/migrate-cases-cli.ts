import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEvalSuites } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { analyse } from "./approve-analysis.js";
import { withRefusal } from "./holdout-access.js";
import { textAfter, writeWhole } from "./migrate-cases-files.js";
import { migrateHoldoutCases } from "./migrate-cases-holdout.js";
import { plan, type PlannedDataset } from "./migrate-cases-plan.js";
import { casesOf, linesOf } from "./migrate-cases-report.js";
import { restoreSealed, seal } from "./migrate-cases-seal.js";
import { selectedSuites } from "./migrate-cases-select.js";
import { type PlannedFile } from "./migrate-cases-rename-plan.js";
import { hasRenameFlags } from "./migrate-cases-renames.js";
import { planRenames } from "./migrate-cases-renaming.js";
import { MIGRATE_COMMAND, refused, type MigrateCasesResult } from "./migrate-cases-types.js";
import { RecordChange, transformOf, type CaseTransform } from "./migrate-cases-transform.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * `agboss eval migrate-cases (--suite <name> | --workflow <name> | --all) --transform <script.ts> [--dry-run] [--json]` (#1031,
 * #888, #1466, #1467): a script the person wrote is run over every record of the `casesFrom` datasets of the chosen suites and the
 * datasets are rewritten. It never signs and never keeps an approval over changed content: only the datasets are written, the
 * ledger, the registry and the policy are sealed for the length of the run (a script that touches one is undone and the
 * migration refused), and every item whose surface moved is stale — a renamed one orphaned beside a new draft — until a person signs
 * the batch (`agboss eval review`, `agboss eval approve`). A semantic change (one of the parts #1449 names) needs an approved
 * intent change when it is signed. Cases written in a suite's source are not rewritten: `agboss eval extract-cases` makes them
 * a dataset first. Reports name cases and top-level fields, never a value.
 *
 * With `--holdout-only` (#1468, decisions 134 and 147), the custodian migrates the hidden set pinned by `holdoutReference` in
 * the external holdout store (`--holdout-store` / `AGBOSS_HOLDOUT_STORE`) with class-only error reporting and opaque `h-…` case
 * reporting, writing the unsigned migrated set to `--out` (mode 0600) for `agboss holdout rotate --replace`.
 */

export type { MigrateCasesResult } from "./migrate-cases-types.js";

/** The function the script exports. */
async function loadTransform(context: CommandContext): Promise<CaseTransform> {
  const given = textOption(context.values, "transform") ?? "";
  const file = resolve(context.io.cwd, given);
  if (!existsSync(file))
    throw usageError(MIGRATE_COMMAND, "usage.option-value", `--transform ${given}: no such file`);
  const transform = transformOf(await import(pathToFileURL(file).href));
  if ("problem" in transform)
    throw refused("eval.migration-invalid", `--transform ${given}: ${transform.problem}`);
  return transform;
}

const touchedApprovals = () =>
  refused(
    "eval.migration-touched-approvals",
    "the transform changed the ledger, the signers' registry or the project policy: they are put back, nothing is migrated",
    "a transform rewrites cases only; approvals are signed by a person",
  );

const isChanged = (one: PlannedDataset): boolean =>
  one.outcomes.some((outcome) => outcome.change !== RecordChange.Unchanged);

/** The transform the command runs: the script's, or none — a rename alone leaves every record as it is. */
const transformOfCommand = (context: CommandContext): Promise<CaseTransform> | CaseTransform =>
  textOption(context.values, "transform") === undefined
    ? (record: Record<string, unknown>): unknown => record
    : loadTransform(context);

/** The datasets and the files of the rename map are written; nothing of the ledger is. */
function writeAll(changed: readonly PlannedDataset[], files: readonly PlannedFile[]): void {
  for (const one of changed) writeWhole(one.source.file, textAfter(one.source, one.outcomes));
  for (const one of files) {
    writeWhole(one.file, one.text);
    if (one.from !== undefined) rmSync(one.from);
  }
}

const datasetsOf = (
  planned: readonly PlannedDataset[],
  changed: readonly PlannedDataset[],
  dryRun: boolean,
): MigrateCasesResult["datasets"] =>
  planned.map((one) => ({
    suite: one.suite,
    dataset: one.path,
    records: one.outcomes.length,
    unchanged: one.outcomes.filter((outcome) => outcome.change === RecordChange.Unchanged).length,
    written: !dryRun && changed.includes(one),
  }));

const analysedAfter = (context: CommandContext, wrote: boolean) =>
  wrote ? analyse(context, MIGRATE_COMMAND) : Promise.resolve(undefined);

function assertMigrateFlags(context: CommandContext, holdoutOnly: boolean): void {
  if (
    !holdoutOnly &&
    (textOption(context.values, "out") !== undefined ||
      textOption(context.values, "holdout-store") !== undefined)
  )
    throw usageError(
      MIGRATE_COMMAND,
      "usage.option-value",
      "--out and --holdout-store require --holdout-only",
    );
  if (textOption(context.values, "transform") === undefined && !hasRenameFlags(context))
    throw usageError(
      MIGRATE_COMMAND,
      "usage.missing-argument",
      "option --transform <script.ts> is required (or --rename / --rename-map)",
    );
}

export async function evalMigrateCasesCommand(context: CommandContext): Promise<CommandOutcome> {
  const holdoutOnly = flagOption(context.values, "holdout-only");
  assertMigrateFlags(context, holdoutOnly);
  if (holdoutOnly) return withRefusal(() => migrateHoldoutCases(context, transformOfCommand));
  const dryRun = flagOption(context.values, "dry-run");
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  const suites = await selectedSuites(context, loaded, found);
  const root = rootOf(context, loaded.path.file);
  const sealed = seal(context, root);
  const transform = await transformOfCommand(context);
  const before = await analyse(context, MIGRATE_COMMAND);
  const { planned, inline } = await plan(suites, root, transform);
  if (restoreSealed(sealed)) throw touchedApprovals();
  const changed = planned.filter(isChanged);
  const moved = await planRenames(context, loaded, found, suites, before);
  if (!dryRun) writeAll(changed, moved.files);
  const after = await analysedAfter(
    context,
    !dryRun && (changed.length > 0 || moved.files.length > 0),
  );
  if (restoreSealed(sealed)) throw touchedApprovals();
  const cases = casesOf(planned, before, after);
  const result: MigrateCasesResult = {
    dryRun,
    datasets: datasetsOf(planned, changed, dryRun),
    cases,
    inlineSuites: inline,
    renames: moved.reports,
    needsSignature: cases.filter((one) => one.needsSignature).length,
    approvalsUntouched: true,
  };
  for (const line of linesOf(result)) context.say(line);
  const written = [...changed.map((one) => one.source.file), ...moved.files.map((one) => one.file)];
  return { result, modified: dryRun ? [] : written };
}
