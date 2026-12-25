import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ExperimentError, type ExperimentRecord, type ExperimentStatus } from "@agboss/core";
import { commandLineOf } from "./cli/command-line.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { scopeOf } from "./cli/operator-options.js";
import { waitingFor } from "./doctor-experiments.js";
import {
  bpsOption,
  COMMAND,
  needed,
  numberOf,
  summaryOf,
  told,
  weightOf,
} from "./experiments-format.js";
import { openOperatorSurface } from "./operator/open-surface.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { placePartsOf } from "./operator/remote-options.js";

/** `agboss experiments …` (#1665, ADR-0048): local `app.experiments` or remote `/control/v1/experiments/*`. Changes require `--yes`. */
type Experiments = OperatorSurface["experiments"];
type Verb = (context: CommandContext, experiments: Experiments) => Promise<CommandOutcome>;

const changing =
  (
    change: (
      context: CommandContext,
      experiments: Experiments,
      id: string,
    ) => Promise<ExperimentRecord>,
  ): Verb =>
  async (context, experiments) => {
    const experiment = await change(context, experiments, needed(context, "id"));
    told(context, experiment);
    return { result: { experiment } };
  };

function inputOf(context: CommandContext): unknown {
  const file = needed(context, "file");
  try {
    return JSON.parse(readFileSync(resolve(context.io.cwd, file), "utf8"));
  } catch (error) {
    const reason = error instanceof SyntaxError ? "it is no JSON" : "it cannot be read";
    throw usageError(COMMAND, "usage.option-value", `option --file ${file}: ${reason}`);
  }
}

const create: Verb = async (context, experiments) => {
  const created = await experiments.create(
    inputOf(context) as Parameters<typeof experiments.create>[0],
  );
  told(context, created.experiment);
  for (const warning of created.warnings) context.say(`  note: ${warning}`);
  return { result: created };
};

const list: Verb = async (context, experiments) => {
  const limit = numberOf(context, "limit", {
    rule: "a whole number from 1 to 1000",
    isValid: (value) => Number.isInteger(value) && value >= 1 && value <= 1000,
  });
  const status = textOption(context.values, "status") as ExperimentStatus | undefined;
  const scope = scopeOf(context, COMMAND);
  const items = await experiments.list({
    workflow: textOption(context.values, "workflow"),
    ...(status === undefined ? {} : { statuses: [status] }),
    ...("tenantId" in scope ? { tenantId: scope.tenantId } : {}),
    limit: limit ?? 100,
  });
  if (items.length === 0) context.say("no experiments");
  for (const record of items) told(context, record);
  return { result: { items: items.map(summaryOf) } };
};

const status: Verb = async (context, experiments) => {
  const report = await experiments.status(needed(context, "id"));
  told(context, report.experiment);
  if (["active", "promoted"].includes(report.experiment.status) && !report.isMonitored)
    context.say(
      "  unmonitored: no worker looks at it, no guardrail and no spend cap of a split acts",
    );
  if (report.isStale) context.say("  stale: it runs past its maxDuration without a decision");
  for (const one of report.queued) context.say(`  ${waitingFor(one, Date.now())}`);
  for (const { variantId, reason, shadows } of report.notCompared ?? [])
    context.say(`  not compared for ${variantId}: ${String(shadows)} shadows (${reason})`);
  return { result: report };
};

const gate: Verb = async (context, experiments) => {
  const [id, variantId] = [needed(context, "id"), needed(context, "variant")];
  const verdict = await experiments.gate(id, variantId);
  context.say(`${variantId}: ${verdict}`);
  const result = { experimentId: id, variantId, verdict };
  if (verdict === "promote") return { result };
  const isRollback = verdict === "rollback";
  return {
    result,
    failure: new CliError(
      isRollback ? "quality" : "eval-blocked",
      isRollback ? "experiment.rollback" : "experiment.undecided",
      isRollback
        ? `variant ${variantId} was rolled back`
        : `variant ${variantId} is not decided yet: it is never promoted for lack of an answer`,
      {
        nextCommand: commandLineOf("experiments status", [
          ["id", id],
          ["json", true],
        ]),
      },
    ),
  };
};

const addVariant = changing((context, experiments, id) => {
  const profile = textOption(context.values, "candidate-profile");
  const buildId = textOption(context.values, "build");
  if ((profile === undefined) === (buildId === undefined))
    throw usageError(
      COMMAND,
      "usage.option-value",
      "name --candidate-profile <name> or --build <id>, one of them",
    );
  const maxSpendUsd = numberOf(context, "max-spend-usd", {
    rule: "an amount of 0 or more",
    isValid: (value) => value >= 0,
  });
  return experiments.reweight(id, {
    addVariants: [
      {
        variantId: needed(context, "variant"),
        weightBps: weightOf(context),
        profile,
        buildId,
        maxSpendUsd,
      },
    ],
  });
});

const READS: Readonly<Record<string, Verb>> = { list, status, gate };
const CHANGES: Readonly<Record<string, Verb>> = {
  create,
  reweight: changing((context, experiments, id) =>
    experiments.reweight(id, { weights: { [needed(context, "variant")]: weightOf(context) } }),
  ),
  "add-variant": addVariant,
  step: changing((context, experiments, id) =>
    experiments.step(id, needed(context, "variant"), bpsOption(context, "from-bps")),
  ),
  promote: changing((context, experiments, id) =>
    experiments.promote(id, needed(context, "variant")),
  ),
  abort: changing((context, experiments, id) => {
    const variantId = textOption(context.values, "variant");
    return variantId === undefined
      ? experiments.abort(id)
      : experiments.abortVariant(id, variantId);
  }),
  close: changing((_context, experiments, id) => experiments.close(id)),
};

function assertConfirmed(context: CommandContext, subcommand: string): void {
  if (flagOption(context.values, "yes")) return;
  const hint = commandLineOf("experiments status", [
    ["id", "<id>"],
    ...placePartsOf(context),
    ["json", true],
  ]);
  throw usageError(
    COMMAND,
    "usage.confirmation-required",
    `agboss experiments ${subcommand} moves live traffic: add --yes to do it`,
    { hint: `look first: ${hint}` },
  );
}

function refused(error: unknown): never {
  if (error instanceof ExperimentError) throw new CliError("conflict", error.code, error.message);
  throw error;
}

export const handle: CommandHandler = async (context) => {
  const [subcommand = ""] = context.positionals;
  const verb = READS[subcommand] ?? CHANGES[subcommand];
  if (verb === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss experiments <subcommand> …"',
    );
  if (CHANGES[subcommand] !== undefined) assertConfirmed(context, subcommand);
  const surface = await openOperatorSurface(context, { registersBuild: false });
  try {
    return await verb(context, surface.experiments).catch(refused);
  } finally {
    await surface.close();
  }
};
