import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checkEvalSuite,
  loadEvalSuites,
  modelJudgesOf,
  seedGeneratorOf,
  seedJudgeDrafts,
  seedWorldOf,
} from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { printable, readLines } from "./judge-fixtures-files.js";
import { buildOf } from "./run-shared.js";
import { maxSpendOf } from "./run-options.js";

/**
 * `agboss eval seed-judge <Judge> [--model <id>] [--provider <name>] [--bootstrap] [--max-spend <usd>] [--json]`
 * (#871, decision 96): draft fixtures for a model judge — 10 mustPass, 10 mustFail, 10 adversarial (3 + 3 + 3
 * with `--bootstrap`) written by a generator model into `eval-suites/judges/<judge>.fixture-drafts.jsonl`,
 * outside the judge's protected surface. They are drafts: `eval review --judge <J> --list` shows them, a person
 * reads each, `eval approve --judge <J> --fixture <ids>` signs the right ones. The generator is `--model` /
 * `--provider`, else the judge's own model with `[judge.same-model-family]` — a project with one API key is
 * not blocked on Day 0.
 */

const COMMAND = "eval seed-judge";

/** The suite and the judge class that carry the name, with the fixtures and drafts files beside the suite. */
async function judgeOf(context: CommandContext, name: string) {
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  for (const one of found) {
    const meta = checkEvalSuite(loaded.application, one.suite);
    const judge = modelJudgesOf(meta).find((judged) => judged.meta.name === name);
    if (judge !== undefined) {
      const dir = join(dirname(one.file), "judges");
      return {
        application: loaded.application,
        judge,
        files: {
          fixtures: join(dir, `${name}.fixtures.jsonl`),
          drafts: join(dir, `${name}.fixture-drafts.jsonl`),
        },
      };
    }
  }
  throw usageError(
    COMMAND,
    "usage.option-value",
    `no model judge named "${printable(name)}" in an eval suite of the application (a code judge has no fixtures to seed)`,
  );
}

/** The generator and the drafts it wrote for the judge. */
async function draftsOf(
  context: CommandContext,
  built: Awaited<ReturnType<typeof buildOf>>,
  found: Awaited<ReturnType<typeof judgeOf>>,
) {
  const { judge, files } = found;
  const name = judge.meta.name;
  const seeded = await seedWorldOf(built, judge.cls, context.io.env);
  if (seeded === undefined)
    throw new CliError(
      "language",
      "eval.judge-no-finish",
      `no workflow of the application has a finish whose output ${printable(name)} judges: there is nothing to write fixtures of`,
    );
  const generator = seedGeneratorOf(seeded.deps, judge.meta, {
    model: textOption(context.values, "model"),
    provider: textOption(context.values, "provider"),
  });
  const made = await seedJudgeDrafts({
    world: seeded.world,
    isBootstrap: flagOption(context.values, "bootstrap"),
    generate: generator.generate,
    spentUsd: generator.spentUsd,
    maxSpendUsd: maxSpendOf(context),
    takenIds: new Set(
      [...readLines(files.fixtures), ...readLines(files.drafts)].map((one) => one.fixture.id),
    ),
  });
  return { generator, made };
}

export async function evalSeedJudgeCommand(context: CommandContext): Promise<CommandOutcome> {
  const name = context.positionals[1];
  if (name === undefined || name === "")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "name the judge: agboss eval seed-judge <Judge>",
    );
  const found = await judgeOf(context, name);
  const { files } = found;
  const built = await buildOf(context, found.application, undefined);
  try {
    const { generator, made } = await draftsOf(context, built, found);
    const existing = readLines(files.drafts).map((one) => one.line);
    if (made.drafts.length > 0) {
      mkdirSync(dirname(files.drafts), { recursive: true });
      writeFileSync(
        files.drafts,
        `${[...existing, ...made.drafts.map((one) => JSON.stringify(one))].join("\n")}\n`,
      );
    }
    const spent = generator.spentUsd();
    context.say(
      `${String(made.drafts.length)} draft fixtures of ${printable(name)} written by ${printable(generator.model)} → ${printable(files.drafts)} (spent $${spent.toFixed(4)}); ${String(made.refused.length)} not taken`,
    );
    for (const one of made.refused) context.say(`not taken: ${one.kind} — ${one.reason}`);
    context.say(
      `read them: ${commandLineOf("eval review", [
        ["judge", name],
        ["list", true],
      ])}; sign the right ones: ${commandLineOf("eval approve", [
        ["judge", name],
        ["fixture", blank("<ids>")],
        ["key", blank("<path>")],
      ])}`,
    );
    return {
      result: {
        judge: name,
        generator: generator.model,
        drafts: made.drafts.map(({ id, kind }) => ({ id, kind })),
        refused: made.refused,
        spentUsd: spent,
      },
      ...(made.drafts.length === 0 ? {} : { created: [files.drafts] }),
      warnings: generator.warning === undefined ? [] : [generator.warning],
    };
  } finally {
    await built.app.close();
  }
}
