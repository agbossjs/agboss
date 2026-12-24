import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  checkEvalSuite,
  generateVariantDrafts,
  loadEvalSuites,
  mergeVariantDrafts,
  parseDraftsFile,
  variantCasesOf,
  variantGeneratorOf,
  variantsWorldOf,
  type EvalDraftsFile,
  type GenerateVariantsResult,
  type VariantCaseSeed,
} from "@agboss/core/internal";
import { commandLineOf } from "../cli/command-line.js";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { listFlag } from "./item-flags.js";
import { printable } from "./judge-fixtures-files.js";
import { writeOutputFile } from "./output-file.js";
import { maxSpendOf, maxTokensOf, suiteOf } from "./run-options.js";
import { buildOf } from "./run-shared.js";

/**
 * `agboss eval variants` (#870 AC1, decision 107): synthesizes DTO-validated paraphrase and
 * counterfactual variant drafts with applicable `VariantRelation`s, writing them to
 * `<suite>.eval-drafts.json` without mutating `.eval-suite.ts`.
 */

const COMMAND = "eval variants";
const DEFAULT_COUNT = 3;

function countOf(context: CommandContext): number {
  const given = textOption(context.values, "count");
  if (given === undefined) return DEFAULT_COUNT;
  const count = Number(given);
  if (Number.isInteger(count) && count >= 1) return count;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --count needs a whole number from 1, got "${given}"`,
  );
}

function selectedCasesOf(
  context: CommandContext,
  suite: string,
  all: readonly VariantCaseSeed[],
): readonly VariantCaseSeed[] {
  const wanted = listFlag(context, "case");
  if (wanted.length === 0) return all;
  const byName = new Map(all.map((one) => [one.name, one]));
  const selected: VariantCaseSeed[] = [];
  const seen = new Set<string>();
  for (const name of wanted) {
    const found = byName.get(name);
    if (found === undefined)
      throw usageError(
        COMMAND,
        "usage.option-value",
        `no case named "${printable(name)}" in ${printable(suite)}`,
      );
    if (!seen.has(name)) {
      seen.add(name);
      selected.push(found);
    }
  }
  return selected;
}

function existingDraftsOf(file: string, suite: string): EvalDraftsFile | undefined {
  if (!existsSync(file)) return undefined;
  const parsed = parseDraftsFile(readFileSync(file, "utf8"), suite);
  if (parsed.kind === "invalid")
    throw new CliError(
      "language",
      "eval.drafts-invalid",
      `${printable(file)} is not a drafts file for ${printable(suite)}: ${printable(parsed.reason)}`,
    );
  return parsed.file;
}

function optionsOf(context: CommandContext) {
  return {
    count: countOf(context),
    maxSpendUsd: maxSpendOf(context),
    maxTokens: maxTokensOf(context),
    model: textOption(context.values, "model"),
    provider: textOption(context.values, "provider"),
  };
}

function outcomeOf(
  context: CommandContext,
  suite: string,
  model: string,
  file: string,
  made: GenerateVariantsResult,
  spent: { readonly usd: number; readonly tokens: number },
): CommandOutcome {
  const safe = printable(suite);
  context.say(
    `${String(made.drafts.length)} variant drafts of ${safe} written by ${printable(model)} → ${printable(file)} (spent $${spent.usd.toFixed(4)}, ${String(spent.tokens)} tokens); ${String(made.refused.length)} not taken`,
  );
  for (const one of made.refused)
    context.say(`not taken: ${printable(one.caseName)} — ${printable(one.reason)}`);
  if (made.budgetExceeded !== undefined)
    context.say(`the ${made.budgetExceeded} limit was reached: remaining cases were skipped`);
  context.say(
    `review them: ${commandLineOf("eval review", [
      ["suite", suite],
      ["list", true],
    ])}; drafts gate nothing until copied into the suite and signed with agboss eval approve`,
  );
  return {
    result: {
      suite,
      generator: model,
      drafts: made.drafts.map(({ name, baseCase, relation }) => ({ name, baseCase, relation })),
      refused: made.refused,
      spentUsd: spent.usd,
      spentTokens: spent.tokens,
      ...(made.budgetExceeded === undefined ? {} : { budgetExceeded: made.budgetExceeded }),
    },
    ...(made.drafts.length === 0 ? {} : { created: [file] }),
  };
}

interface GenerationSpec {
  readonly suite: string;
  readonly meta: ReturnType<typeof checkEvalSuite>;
  readonly cases: readonly VariantCaseSeed[];
  readonly existing: EvalDraftsFile | undefined;
  readonly file: string;
  readonly options: ReturnType<typeof optionsOf>;
}

const noModelsError = (suite: string): CliError =>
  new CliError(
    "language",
    "eval.variants-no-models",
    `${printable(suite)}: the application has no models to generate variants with`,
  );

async function runGeneration(
  context: CommandContext,
  built: Awaited<ReturnType<typeof buildOf>>,
  spec: GenerationSpec,
): Promise<CommandOutcome> {
  const { suite, meta, cases, existing, file, options } = spec;
  const builtWorld = variantsWorldOf(built, meta);
  if (builtWorld === undefined) throw noModelsError(suite);
  const generator = variantGeneratorOf(builtWorld.deps, meta, {
    model: options.model,
    provider: options.provider,
  });
  if (generator === undefined) throw noModelsError(suite);
  const made = await generateVariantDrafts({
    world: builtWorld.world,
    cases,
    count: options.count,
    generate: generator.generate,
    spentUsd: generator.spentUsd,
    spentTokens: generator.spentTokens,
    maxSpendUsd: options.maxSpendUsd,
    maxTokens: options.maxTokens,
    takenNames: new Set((existing?.drafts ?? []).map((one) => one.name)),
  });
  if (made.drafts.length > 0) {
    const merged = mergeVariantDrafts(
      existing,
      { suite, target: builtWorld.world.target },
      made.drafts,
    );
    writeOutputFile(context, file, `${JSON.stringify(merged, null, 2)}\n`);
  }
  return outcomeOf(context, suite, generator.model, file, made, {
    usd: generator.spentUsd(),
    tokens: generator.spentTokens(),
  });
}

export async function evalVariantsCommand(context: CommandContext): Promise<CommandOutcome> {
  const options = optionsOf(context);
  const loaded = await loadCliApplication(context);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  const meta = checkEvalSuite(loaded.application, found.suite);
  const cases = selectedCasesOf(context, found.name, variantCasesOf(meta));
  if (cases.length === 0) {
    context.say(`${printable(found.name)} has no cases to vary`);
    return { result: { suite: found.name, drafts: [], refused: [], spentUsd: 0, spentTokens: 0 } };
  }
  const file =
    textOption(context.values, "out") ??
    join(dirname(found.file), `${found.name}.eval-drafts.json`);
  const existing = existingDraftsOf(resolve(context.io.cwd, file), found.name);
  const built = await buildOf(context, loaded.application, undefined);
  try {
    return await runGeneration(context, built, {
      suite: found.name,
      meta,
      cases,
      existing,
      file,
      options,
    });
  } finally {
    await built.app.close();
  }
}
