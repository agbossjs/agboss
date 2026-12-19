import type { CommandContext, CommandHandler, CommandOutcome } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { featureDiffLines, featureDiffOf } from "./features/feature-report.js";
import { featureVersionsOf, refSources, treeSources } from "./features/feature-versions.js";

/**
 * `agboss features diff <ref> [--json]` (#1703): the decision features the working tree defines against the
 * ones at a git ref — added, removed, changed (a feature's version is a hash of its id, kind, instructions
 * and criteria; its group and tags are not in it; a renamed id is one removed and one added). Read as data
 * from the source: nothing is loaded or run, no model is called.
 */

const COMMAND = "features";

/** The `<ref>` of `agboss features diff <ref>`; a usage error for anything else. */
function refOf(positionals: readonly string[]): string {
  const [subcommand, ref] = positionals;
  if (subcommand !== "diff")
    throw usageError(COMMAND, "usage.missing-argument", 'expected "agboss features diff <ref>"');
  if (ref === undefined || ref === "")
    throw usageError(COMMAND, "usage.missing-argument", "agboss features diff needs a <ref>");
  return ref;
}

/** The problems that stop a definition being read as data, as the one failure the command ends with. */
const notLiteral = (
  problems: readonly { file: string; line: number; message: string }[],
): CliError =>
  new CliError(
    "language",
    "feature-set.not-literal",
    `${String(problems.length)} feature definition(s) are not literal data: ${problems
      .slice(0, 3)
      .map((one) => `${one.file}:${String(one.line)} ${one.message}`)
      .join("; ")}`,
  );

function run(context: CommandContext): CommandOutcome {
  const ref = refOf(context.positionals);
  const { cwd } = context.io;
  const before = featureVersionsOf(refSources(cwd, ref));
  const after = featureVersionsOf(treeSources(cwd));
  const diff = featureDiffOf(ref, before, after);
  featureDiffLines(diff, before, after).forEach(context.say);
  return {
    result: diff,
    ...(diff.problems.length === 0 ? {} : { failure: notLiteral(diff.problems) }),
  };
}

export const handle: CommandHandler = (context) => Promise.resolve().then(() => run(context));
