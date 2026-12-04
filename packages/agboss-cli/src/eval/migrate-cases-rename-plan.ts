import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { evalSuiteOf, type FoundEvalSuite } from "@agboss/core/internal";
import type { CommandContext } from "../cli/context.js";
import { defaultBaselinePathOf } from "./baseline.js";
import { baselineRenamed, cassetteRenamed } from "./migrate-cases-rename-files.js";
import type { Renames } from "./migrate-cases-renames.js";
import { refused } from "./migrate-cases-types.js";

/**
 * Where a rename lands (#1031 AC4, Decision 134): the name is classified by the application it was renamed in — the NEW
 * name is a node of a workflow, a suite or a judge — and a node rename is planned for the baselines and model cassettes of
 * the selected suites. Nothing is written here.
 */

/** What a name is, in the application as it is now. */
export enum RenameKind {
  Node = "node",
  Suite = "suite",
  Judge = "judge",
}

/** The names the application has now. */
export interface KnownNames {
  readonly suites: readonly string[];
  readonly judges: readonly string[];
  readonly nodes: readonly string[];
}

/** One file a rename rewrites. */
export interface PlannedFile {
  readonly file: string;
  readonly text: string;
  readonly changes: number;
}

/** What one rename is and where it lands. */
export interface PlannedRename {
  readonly from: string;
  readonly to: string;
  readonly kind: RenameKind;
}

/** The kind of every rename, by the new name; a name that is none of them, or more than one, is refused. */
export function classified(renames: Renames, known: KnownNames): readonly PlannedRename[] {
  return [...renames].map(([from, to]) => {
    const kinds = [
      ...(known.suites.includes(to) ? [RenameKind.Suite] : []),
      ...(known.judges.includes(to) ? [RenameKind.Judge] : []),
      ...(known.nodes.includes(to) ? [RenameKind.Node] : []),
    ];
    const [kind] = kinds;
    if (kind === undefined)
      throw refused(
        "eval.migration-invalid",
        `${to} is no node, suite or judge of the application: rename it in the source first`,
      );
    if (kinds.length > 1)
      throw refused(
        "eval.migration-invalid",
        `${to} is more than one kind of name (${kinds.join(", ")})`,
      );
    return { from, to, kind };
  });
}

/** The baselines of a suite: `<dir>/<suite>[.<profile>].baseline.json`. */
function baselinesOf(context: CommandContext, suite: string): readonly string[] {
  const dir = resolve(context.io.cwd, dirname(defaultBaselinePathOf(context, suite)));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith(`${suite}.`) && name.endsWith(".baseline.json"))
    .sort()
    .map((name) => join(dir, name));
}

/** The model cassette file of a suite, when it names one that is there. */
function cassetteOf(found: FoundEvalSuite): string | undefined {
  const cassette = evalSuiteOf(found.suite)?.modelCassette;
  if (cassette === undefined) return undefined;
  const file = resolve(
    dirname(found.file),
    cassette.dir ?? "__cassettes__",
    `${cassette.name ?? found.name}.cassette.json`,
  );
  return existsSync(file) ? file : undefined;
}

/** The files a node rename rewrites, with their new text; only those where a name moved. */
export function nodeRenameFiles(
  context: CommandContext,
  suites: readonly FoundEvalSuite[],
  renames: Renames,
  root: string,
): readonly PlannedFile[] {
  const files = suites.flatMap((found) => [
    ...baselinesOf(context, found.name).map((file) => ({ file, rewrite: baselineRenamed })),
    ...(cassetteOf(found) === undefined
      ? []
      : [{ file: cassetteOf(found) ?? "", rewrite: cassetteRenamed }]),
  ]);
  return files.flatMap(({ file, rewrite }) => {
    let result: { text: string; changes: number };
    try {
      result = rewrite(readFileSync(file, "utf8"), renames);
    } catch {
      throw refused(
        "eval.migration-invalid",
        `${relative(root, file) || file} is not JSON: it is not renamed`,
      );
    }
    return result.changes === 0 ? [] : [{ file, ...result }];
  });
}
