import { relative } from "node:path";
import { blank, commandLineOf } from "../cli/command-line.js";
import type { loadCliApplication } from "../cli/cli-application.js";
import type { CommandContext } from "../cli/context.js";
import type { analyse } from "./approve-analysis.js";
import {
  classified,
  idRenameFiles,
  nodeRenameFiles,
  RenameKind,
  type PlannedFile,
  type PlannedRename,
} from "./migrate-cases-rename-plan.js";
import { renamesOf, type Renames } from "./migrate-cases-renames.js";
import type { MigratedRename } from "./migrate-cases-types.js";
import { graphOf } from "./node-coverage/input.js";

/**
 * The rename map of a migration (#1031 AC4, decision 134), planned: a node's name moves in the baselines and model cassettes of
 * the selected suites (the node is no ledger item); a suite's baseline file moves to its new name and a judge's id moves
 * in the baselines — and the ledger items of a suite or a judge move only by a signature, so those renames say the command
 * that signs them in one batch (`agboss eval approve --rename`).
 */

type Application = Awaited<ReturnType<typeof loadCliApplication>>;
type Selected = Parameters<typeof nodeRenameFiles>[1];

/** The command that signs a suite's or a judge's renames in one batch. */
const signCommandOf = (planned: readonly PlannedRename[]): string =>
  commandLineOf("eval approve", [
    ["key", blank("<your key>")],
    ["rename", planned.map((one) => `${one.from}=${one.to}`)],
    ["reason", blank('"<why>"')],
  ]);

/** The renames of one kind as a map. */
const mapOf = (planned: readonly PlannedRename[], kind: RenameKind): Renames =>
  new Map(planned.filter((one) => one.kind === kind).map((one) => [one.from, one.to]));

/** What each kind of rename rewrites. */
function filesOf(
  context: CommandContext,
  selected: Selected,
  planned: readonly PlannedRename[],
  root: string,
): Readonly<Record<RenameKind, readonly PlannedFile[]>> {
  const nodes = mapOf(planned, RenameKind.Node);
  const suites = mapOf(planned, RenameKind.Suite);
  const judges = mapOf(planned, RenameKind.Judge);
  return {
    [RenameKind.Node]: nodes.size === 0 ? [] : nodeRenameFiles(context, selected, nodes, root),
    [RenameKind.Suite]:
      suites.size === 0 ? [] : idRenameFiles(context, selected, suites, RenameKind.Suite, root),
    [RenameKind.Judge]:
      judges.size === 0 ? [] : idRenameFiles(context, selected, judges, RenameKind.Judge, root),
  };
}

/** The renames of the rename map and the files they rewrite. */
export async function planRenames(
  context: CommandContext,
  loaded: Application,
  found: readonly { readonly name: string }[],
  selected: Selected,
  before: Awaited<ReturnType<typeof analyse>>,
): Promise<{
  readonly reports: readonly MigratedRename[];
  readonly files: readonly PlannedFile[];
}> {
  const renames = renamesOf(context);
  if (renames === undefined) return { reports: [], files: [] };
  const graph = await graphOf(context, loaded);
  const planned = classified(renames, {
    suites: found.map((one) => one.name),
    judges: [...before.surfaces.keys()]
      .filter((id) => id.startsWith("judge:"))
      .map((id) => id.slice(6)),
    nodes: graph.workflows.flatMap((one) => one.nodes.map((node) => node.name)),
  });
  const files = filesOf(context, selected, planned, before.root);
  const signed = planned.filter((one) => one.kind !== RenameKind.Node);
  return {
    files: Object.values(files).flat(),
    reports: planned.map((one) => ({
      from: one.from,
      to: one.to,
      kind: one.kind,
      files: files[one.kind].map((file) => ({
        file: relative(before.root, file.file),
        changes: file.changes,
      })),
      ...(one.kind === RenameKind.Node ? {} : { nextCommand: signCommandOf(signed) }),
    })),
  };
}
