import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ItemState, type TriagePlan } from "@agboss/core/internal";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { analyse, type Analysis } from "./approve-analysis.js";
import { readRunArtifact } from "./run-artifact.js";
import { applyAnswers, type ExistingIntent, type TriageWrite } from "./triage-apply.js";
import { triageFactsOf } from "./triage-facts.js";
import { planOf } from "./triage-questions.js";
import { requireWorkflowFolder, writeIntentFiles } from "./triage-write.js";

/**
 * `agboss eval triage --report <run.json> [--answers <answers.json>] [--write-intents] [--per-case] [--show-text]`
 * (#1558): at $0 and offline, the failed approved cases of a run sorted into `regression`, `intent-change-candidate`,
 * `structural` and `undecided`. Without `--answers` it prints the plan — what the run already says, and a few closed
 * questions per cluster of cases; with them it sorts every case, and with `--write-intents` drafts the unsigned
 * `.intent.yaml` files and prints the commands a person types to sign them. It never signs, and never writes the ledger.
 */

const COMMAND = "eval triage";

/** The existing intent change files, by item id, and whether nobody signed them. */
function existingOf(found: Analysis): ReadonlyMap<string, ExistingIntent> {
  return new Map(
    [...found.intentFiles.intents].map(([itemId, one]) => {
      const state = found.statuses.find((status) => status.itemId === itemId)?.state;
      return [
        itemId,
        { intent: one.intent, isDraft: state === ItemState.Draft || state === undefined },
      ];
    }),
  );
}

function readAnswers(context: CommandContext, path: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(context.io.cwd, path), "utf8")) as unknown;
  } catch {
    throw usageError(COMMAND, "usage.option-value", `--answers ${path}: not a readable JSON file`);
  }
}

/** The clusters the answers say were split, as the plan listed them. */
function splitsOf(answers: unknown): ReadonlySet<string> {
  const given = (answers as { splitClusters?: unknown } | null)?.splitClusters;
  if (given === undefined) return new Set();
  if (!Array.isArray(given) || given.some((one) => typeof one !== "string"))
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--answers: splitClusters is a list of cluster ids",
    );
  return new Set(given as string[]);
}

const linesOf = (plan: TriagePlan): string[] => [
  `${String(plan.clusters.length)} cluster(s) to answer, ${String(plan.buckets.regression.length)} regression(s) locked, ${String(plan.buckets.structural.length)} structural, ${String(plan.prechecked.judgeUnreliable.length + plan.prechecked.simulatorInvalid.length + plan.prechecked.driftOrInconclusive.length)} prechecked`,
  ...plan.clusters.map(
    (one) =>
      `  ${one.clusterId}: ${String(one.caseIds.length)} case(s), checks ${one.failedChecks.join(", ") || "none"}, cohorts ${one.baseCohorts.join(", ")}`,
  ),
];

/** The options of a call, read once. */
interface Reading {
  readonly report: string;
  readonly answers: string | undefined;
  readonly write: boolean;
  readonly perCase: boolean;
  readonly showText: boolean;
  readonly cohortWide: boolean;
}

function readingOf(context: CommandContext): Reading {
  const report = textOption(context.values, "report");
  if (report === undefined)
    throw usageError(COMMAND, "usage.missing-option", "expected --report <run.json>");
  const answers = textOption(context.values, "answers");
  const write = flagOption(context.values, "write-intents");
  if (flagOption(context.values, "cohort-wide") && !write)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--cohort-wide shapes the drafts --write-intents writes: give --write-intents",
    );
  if (write && answers === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--write-intents writes what --answers decided: give --answers <answers.json>",
    );
  return {
    report,
    answers,
    write,
    perCase: flagOption(context.values, "per-case"),
    showText: flagOption(context.values, "show-text"),
    cohortWide: flagOption(context.values, "cohort-wide"),
  };
}

/** Writes the drafts the answers made, under the project's intent changes and nowhere else. */
function writeDrafts(
  context: CommandContext,
  found: Analysis,
  writes: readonly TriageWrite[],
): void {
  writeIntentFiles(found.root, writes);
  for (const file of writes)
    context.say(`draft intent change (unsigned: a person signs it) → ${file.path}`);
}

export async function evalTriageCommand(context: CommandContext): Promise<CommandOutcome> {
  const reading = readingOf(context);
  const report = readRunArtifact(context, reading.report);
  requireWorkflowFolder(report.workflow.name);
  const found = await analyse(context, COMMAND);
  const answers = reading.answers === undefined ? undefined : readAnswers(context, reading.answers);
  const build = (split: ReadonlySet<string> | "all"): TriagePlan =>
    planOf({
      runId: `${report.suite}@${report.startedAt.toISOString()}`,
      suite: report.suite,
      workflow: report.workflow.name,
      cases: triageFactsOf(found, report, reading.showText),
      draftSummaries: summariesOf(found),
      split,
    });
  const plan = build(reading.perCase ? "all" : splitsOf(answers));
  if (answers === undefined) {
    for (const line of linesOf(plan)) context.say(line);
    return { result: plan };
  }
  const applied = applyAnswers(
    {
      plan,
      answers,
      today: new Date().toISOString().slice(0, 10),
      existing: existingOf(found),
      scopeNodes: report.target === undefined ? [] : [report.target.name],
      cohortWide: reading.cohortWide,
    },
    reading.write,
  );
  writeDrafts(context, found, applied.writes);
  for (const line of applied.result.commands) context.say(line);
  const more = [...splitsOf(answers), ...applied.splits];
  const followUp =
    applied.splits.length === 0 || reading.perCase
      ? undefined
      : followUpOf(build(new Set(more)), applied.splits);
  return {
    result: { ...applied.result, ...(followUp === undefined ? {} : { followUp }) },
    created: applied.writes.map((one) => one.path),
  };
}

/** What each unsigned or signed intent change's evidence says, for the clusters it agrees with. */
const summariesOf = (found: Analysis): ReadonlyMap<string, readonly string[]> =>
  new Map(
    [...found.intentFiles.intents].map(([id, one]) => [
      id,
      (one.intent.evidence ?? []).map((item) => item.summary),
    ]),
  );

/** The plan with only the per-case clusters the answers just split, its hash that of the whole. */
function followUpOf(full: TriagePlan, splits: readonly string[]): TriagePlan {
  return {
    ...full,
    clusters: full.clusters.filter((one) =>
      splits.some((id) => one.clusterId.startsWith(`${id}~`)),
    ),
  };
}
