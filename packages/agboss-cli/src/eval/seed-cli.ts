import { dirname, join, resolve } from "node:path";
import { checkEvalSuite, loadEvalSuites, seedSuite } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { writeOutputFile } from "./output-file.js";
import { suiteOf } from "./run-cli.js";

/**
 * `agboss eval seed [--suite <name>] [--from-cassette <path>] [--count <n>]` (#870): the drafts of a
 * suite of one node at $0 — nothing runs, no model is called — written to
 * `<suite>.eval-drafts.json` beside the suite's file. A draft is never a case: it gates nothing,
 * keeps what was observed apart from what could be expected, and a route no run reaches is listed
 * as unresolved. TODO #1467: `eval review` / `eval approve` turn a draft into a signed case.
 */

const COMMAND = "eval seed";

/** `--count <n>`: a whole number from 1; none without it. */
function countOf(context: CommandContext): number | undefined {
  const given = textOption(context.values, "count");
  if (given === undefined) return undefined;
  const count = Number(given);
  if (Number.isInteger(count) && count >= 1) return count;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --count needs a whole number from 1, got "${given}"`,
  );
}

export async function evalSeedCommand(context: CommandContext): Promise<CommandOutcome> {
  const count = countOf(context);
  const cassette = textOption(context.values, "from-cassette");
  const loaded = await loadCliApplication(context);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  const meta = checkEvalSuite(loaded.application, found.suite);
  if (meta.target === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `${found.name} runs a workflow's start: eval seed seeds a suite of one node (@EvalSuite({ target }))`,
    );
  const seeded = seedSuite(meta, {
    ...(cassette === undefined ? {} : { cassette: resolve(context.io.cwd, cassette) }),
    ...(count === undefined ? {} : { count }),
  });
  const file =
    textOption(context.values, "out") ??
    join(dirname(found.file), `${found.name}.eval-drafts.json`);
  writeOutputFile(context, file, `${JSON.stringify(seeded, null, 2)}\n`);
  context.say(
    `${String(seeded.drafts.length)} drafts, ${String(seeded.unresolved.length)} unresolved → ${file}`,
  );
  for (const item of seeded.unresolved) context.say(`unresolved: ${item.what} — ${item.reason}`);
  return { result: seeded, created: [file] };
}
