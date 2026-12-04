import { relative } from "node:path";
import type { loadCliApplication } from "../cli/cli-application.js";
import type { CommandContext } from "../cli/context.js";
import type { analyse } from "./approve-analysis.js";
import {
  classified,
  nodeRenameFiles,
  RenameKind,
  type PlannedFile,
} from "./migrate-cases-rename-plan.js";
import { renamesOf } from "./migrate-cases-renames.js";
import { refused, type MigratedRename } from "./migrate-cases-types.js";
import { graphOf } from "./node-coverage/input.js";

/** The renames of the rename map and the files a node rename rewrites; suite and judge renames are not built yet. */
export async function planRenames(
  context: CommandContext,
  loaded: Awaited<ReturnType<typeof loadCliApplication>>,
  found: readonly { readonly name: string }[],
  selected: Parameters<typeof nodeRenameFiles>[1],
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
  const moved = planned.find((one) => one.kind !== RenameKind.Node);
  if (moved !== undefined)
    throw refused(
      "eval.migration-invalid",
      `${moved.from} → ${moved.to} renames a ${moved.kind}, which moves a ledger item: not supported yet`,
    );
  const files = nodeRenameFiles(context, selected, renames, before.root);
  return {
    files,
    reports: planned.map((one) => ({
      from: one.from,
      to: one.to,
      kind: one.kind,
      files: files.map((file) => ({
        file: relative(before.root, file.file),
        changes: file.changes,
      })),
    })),
  };
}
