import { diffFeatures } from "@agboss/core";
import type { CommandHandler } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { featureVersionsOf, refSources, treeSources } from "./features/feature-versions.js";

/**
 * `agboss features diff <ref> [--json]` (#1703): the decision features the working tree defines against the
 * ones at a git ref — added, removed, changed (a feature's version is a hash of its id, kind, instructions
 * and criteria; its group and tags are not in it; a renamed id is one removed and one added). Read as data
 * from the source: nothing is loaded or run, no model is called.
 */

const COMMAND = "features";

export const handle: CommandHandler = (context) => {
  const [subcommand, ref] = context.positionals;
  if (subcommand !== "diff")
    return Promise.reject(
      usageError(COMMAND, "usage.missing-argument", 'expected "agboss features diff <ref>"'),
    );
  if (ref === undefined || ref === "")
    return Promise.reject(
      usageError(COMMAND, "usage.missing-argument", "agboss features diff needs a <ref>"),
    );
  const { cwd } = context.io;
  let before;
  try {
    before = featureVersionsOf(refSources(cwd, ref));
  } catch (error) {
    return Promise.reject(
      new CliError(
        "usage",
        "features.unknown-ref",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }
  const after = featureVersionsOf(treeSources(cwd));
  const changes = diffFeatures(
    Object.fromEntries([...before.versions].map(([id, one]) => [id, one.hash])),
    Object.fromEntries([...after.versions].map(([id, one]) => [id, one.hash])),
  );
  const unchanged =
    [...after.versions.keys()].length - changes.added.length - changes.changed.length;
  const where = (at: typeof after, id: string): string => {
    const found = at.versions.get(id);
    return found === undefined ? "" : `  (${found.file}:${String(found.line)})`;
  };
  for (const id of changes.added) context.say(`+ ${id}${where(after, id)}`);
  for (const id of changes.removed) context.say(`- ${id}${where(before, id)}`);
  for (const id of changes.changed) context.say(`~ ${id}${where(after, id)}`);
  context.say(
    `${ref}: ${String(changes.added.length)} added, ${String(changes.removed.length)} removed, ${String(changes.changed.length)} changed, ${String(unchanged)} unchanged`,
  );
  const problems = [...before.problems, ...after.problems];
  const failure =
    problems.length === 0
      ? undefined
      : new CliError(
          "language",
          "feature-set.not-literal",
          `${String(problems.length)} feature definition(s) are not literal data: ${problems
            .slice(0, 3)
            .map((one) => `${one.file}:${String(one.line)} ${one.message}`)
            .join("; ")}`,
        );
  return Promise.resolve({
    result: { ref, ...changes, unchanged, problems },
    ...(failure === undefined ? {} : { failure }),
  });
};
