import {
  bundleOfRecords,
  checkEvalSuite,
  classIdOf,
  loadEvalSuites,
  type ChainAccess,
  type FoundEvalSuite,
  type HoldoutState,
} from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { type CliError } from "../cli/errors.js";
import { accessOf, storeOf } from "./holdout-access.js";
import {
  assertOutFlag,
  outPlanOf,
  verifiedBundleOf,
  verifiedStateOf,
  writeHoldout,
  type OutTarget,
} from "./migrate-cases-holdout-files.js";
import {
  holdoutLinesOf,
  holdoutResultOf,
  type PlannedHoldout,
} from "./migrate-cases-holdout-report.js";
import { classified } from "./migrate-cases-rename-plan.js";
import { renamesOf } from "./migrate-cases-renames.js";
import { restoreSealed, seal, type Sealed } from "./migrate-cases-seal.js";
import { selectedSuites } from "./migrate-cases-select.js";
import { migrateRecords, namesAfter, type CaseTransform } from "./migrate-cases-transform.js";
import { refused, type MigratedRename } from "./migrate-cases-types.js";
import { graphOf } from "./node-coverage/input.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * `agboss eval migrate-cases --holdout-only` (#1031 AC2, decisions 134 and 147, composed with #1468): verifies the holdout
 * store, chain and pinned `holdoutReference`, runs `--transform` under class-only error detail and sealed trust files, and
 * writes the unsigned migrated set to `--out` (mode 0600) for `agboss holdout rotate --replace`.
 */

interface PinnedSuiteRef {
  readonly suite: string;
  readonly holdoutReference: string;
}

const touchedApprovals = (): CliError =>
  refused(
    "eval.migration-touched-approvals",
    "the transform changed the ledger, the signers' registry or the project policy: they are put back, nothing is migrated",
    "a transform rewrites cases only; approvals are signed by a person",
  );

async function planOneHoldout(
  access: ChainAccess,
  state: HoldoutState,
  pin: PinnedSuiteRef & { readonly oldSuite?: string },
  transform: CaseTransform,
  sealed: Sealed,
): Promise<PlannedHoldout> {
  const bundle = await verifiedBundleOf(
    access,
    state,
    pin.suite,
    pin.holdoutReference,
    pin.oldSuite,
  );
  const outcomes = await migrateRecords(
    bundle.cases.map((one) => one.record),
    transform,
    { suite: pin.suite, dataset: pin.holdoutReference },
    "class-only",
  );
  if (restoreSealed(sealed)) throw touchedApprovals();
  if ("problem" in outcomes)
    throw refused("eval.migration-invalid", `${pin.suite}: ${outcomes.problem}`);
  if (namesAfter(outcomes).twice.length > 0)
    throw refused(
      "eval.migration-invalid",
      `${pin.suite}: the migration would leave duplicate case names in the holdout set`,
    );
  const kept = outcomes.flatMap((one) => (one.record === undefined ? [] : [one.record]));
  const made = bundleOfRecords(kept);
  if ("problem" in made)
    throw refused(
      "eval.migration-invalid",
      `${pin.suite}: the migrated holdout set is invalid (${made.problem})`,
    );
  const pairs = bundle.cases.flatMap((beforeCase, index) =>
    outcomes.slice(index, index + 1).map((outcome) => ({ beforeCase, outcome })),
  );
  return {
    suite: pin.suite,
    holdoutReference: pin.holdoutReference,
    pairs,
    kept,
    nextBundle: made.bundle,
  };
}

async function holdoutRenamesOf(
  context: CommandContext,
  loaded: Awaited<ReturnType<typeof loadCliApplication>>,
  found: readonly FoundEvalSuite[],
): Promise<{
  readonly reports: readonly MigratedRename[];
  readonly oldSuiteByNew: ReadonlyMap<string, string>;
}> {
  const renames = renamesOf(context);
  if (renames === undefined) return { reports: [], oldSuiteByNew: new Map() };
  const graph = await graphOf(context, loaded);
  const planned = classified(renames, {
    suites: found.map((one) => one.name),
    judges: found.flatMap((one) =>
      checkEvalSuite(loaded.application, one.suite).judges.map((judge) => classIdOf(judge)),
    ),
    nodes: graph.workflows.flatMap((one) => one.nodes.map((node) => node.name)),
  });
  return {
    reports: planned.map((one) => ({ from: one.from, to: one.to, kind: one.kind, files: [] })),
    oldSuiteByNew: new Map(planned.map((one) => [one.to, one.from])),
  };
}

function pinnedSuitesOf(
  application: Awaited<ReturnType<typeof loadCliApplication>>["application"],
  suites: readonly FoundEvalSuite[],
): readonly [PinnedSuiteRef, ...PinnedSuiteRef[]] {
  const pinned = suites.flatMap((one) => {
    const ref = checkEvalSuite(application, one.suite).holdoutReference;
    return ref === undefined ? [] : [{ suite: one.name, holdoutReference: ref }];
  });
  const [first, ...more] = pinned;
  if (first !== undefined) return [first, ...more];
  const [only, second] = suites;
  throw refused(
    "eval.migration-invalid",
    only !== undefined && second === undefined
      ? `${only.name}: the suite pins no holdoutReference`
      : "no selected suite pins a holdoutReference",
  );
}

/** Runs `agboss eval migrate-cases --holdout-only`. */
export async function migrateHoldoutCases(
  context: CommandContext,
  loadTransform: (context: CommandContext) => Promise<CaseTransform> | CaseTransform,
): Promise<CommandOutcome> {
  const dryRun = flagOption(context.values, "dry-run");
  const givenOut = textOption(context.values, "out");
  assertOutFlag(dryRun, givenOut);
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  const suites = await selectedSuites(context, loaded, found);
  const pinned = pinnedSuitesOf(loaded.application, suites);
  const [firstPin, ...morePins] = pinned;
  const writeTargetOf: ((suite: string) => OutTarget) | undefined = outPlanOf(
    context.io.cwd,
    dryRun,
    givenOut,
    [firstPin.suite, ...morePins.map((one) => one.suite)],
  );
  const root = rootOf(context, loaded.path.file);
  const moved = await holdoutRenamesOf(context, loaded, found);
  const access = accessOf(context, root, storeOf(context));
  const state = await verifiedStateOf(access);
  const sealed = seal(context, root);
  const transform = await loadTransform(context);
  const planned: PlannedHoldout[] = [];
  for (const pin of pinned)
    planned.push(
      await planOneHoldout(
        access,
        state,
        { ...pin, oldSuite: moved.oldSuiteByNew.get(pin.suite) },
        transform,
        sealed,
      ),
    );
  const written =
    writeTargetOf === undefined
      ? []
      : planned.map((one) => writeHoldout(one, writeTargetOf(one.suite)));
  const result = holdoutResultOf(dryRun, planned, moved.reports);
  for (const line of holdoutLinesOf(result)) context.say(line);
  return { result, modified: written };
}
