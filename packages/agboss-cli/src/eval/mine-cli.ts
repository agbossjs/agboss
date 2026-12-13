import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSurrogates,
  disagreementLineOf,
  DRAFTED_BUCKETS,
  draftsOf,
  intentDraftOf,
  intentPathOf,
  intentTextOf,
  Miner,
  perBucket,
  surrogateSaltOf,
  type MiningReport,
  type Signal,
} from "@agboss/core/internal";
import type { ExecutionHistoryRecord } from "@agboss/core/stores";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { limitOf, sinceOf, tenantOf, untilOf, type Reading } from "./mine-options.js";
import { recordsOf } from "./mine-records.js";
import { writeOutputFile } from "./output-file.js";
import {
  recordSpinsOf,
  spinLinesOf,
  spinPartOf,
  type ExecutionSpinFinding,
} from "./spin-findings.js";

/**
 * `agboss eval mine-traces` (#1030): the kept executions mined at $0 — no model is called — from the
 * live history or an `agboss executions export` file, into five buckets of signal. What it prints is
 * structure: counts, clusters, component names, error codes and a sample's execution id. The free
 * text of production (an input, a comment, a tag) is shown only with `--show-text`, each piece in an
 * envelope marked untrusted that names where it came from (#1453, decision 18). Drafts it writes
 * carry their provenance and are never approved cases (#870, #1467). Each record's tool calls are read for
 * tool spins too (#1525): `spinDetected` and `findings` in the result, a line per finding naming `loopPolicy`.
 */

/** The report with at most `limit` clusters per bucket. */
function shortened(report: MiningReport, limit: number): MiningReport {
  const buckets = perBucket((bucket) => ({
    executions: report.buckets[bucket].executions,
    clusters: report.buckets[bucket].clusters.slice(0, limit),
  }));
  return { ...report, buckets };
}

/** The lines a person reads: one per cluster, structure only. */
function linesOf(report: MiningReport): string[] {
  const lines = [`mined ${String(report.records)} executions at $0`];
  if (report.skippedCompacted > 0)
    lines.push(
      `skipped ${String(report.skippedCompacted)} executions whose payloads were compacted: nothing is left to mine`,
    );
  for (const [bucket, one] of Object.entries(report.buckets)) {
    lines.push(
      `${bucket}: ${String(one.executions)} executions, ${String(one.clusters.length)} clusters`,
    );
    for (const cluster of one.clusters)
      lines.push(
        `  ${String(cluster.count)}x ${cluster.signal} in ${cluster.workflow} route ${cluster.routeSignature} (sample ${cluster.sample.executionId})`,
      );
  }
  for (const proposal of report.intentChangeProposals)
    lines.push(
      `draft intent change: ${proposal.workflow} route ${proposal.routeSignature} (${String(proposal.evidence.negativeFeedback)} negative feedback, ${String(proposal.evidence.toolApprovalCorrections)} corrections) — a draft until a person signs it`,
    );
  return lines;
}

/**
 * Writes the draft intent changes the mining proposes (#1449): one file per proposal under `eval-suites/intent-changes/`,
 * never over a file that is there (a person's edits and a signed intent change stay), each a draft until an approver
 * signs it. The cohorts and the statement are left for a person: the miner knows a route, not who the users are.
 */
function writeIntentDrafts(
  context: CommandContext,
  report: MiningReport,
  now: Date,
): readonly string[] {
  const written: string[] = [];
  for (const proposal of report.intentChangeProposals) {
    const draft = intentDraftOf(proposal, `mine-${now.toISOString()}`);
    const path = intentPathOf(draft);
    if (existsSync(resolve(context.io.cwd, path))) {
      context.say(`kept ${path}: a file is already there`);
      continue;
    }
    writeOutputFile(context, path, intentTextOf(draft));
    context.say(`draft intent change (a draft until a person signs it) → ${path}`);
    written.push(path);
  }
  return written;
}

/** The project's committed salt (`eval/surrogate.salt`), when it has one (#885). */
function surrogateSaltOverride(context: CommandContext): string | undefined {
  const file = resolve(context.io.cwd, "eval", "surrogate.salt");
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** Writes the drafts of the mined samples, every one through its trace's surrogates; the file. */
function writeDrafts(context: CommandContext, miner: Miner, reading: Reading): string {
  const target = reading.workflow ?? "workflows";
  const suite = textOption(context.values, "suite") ?? `${target}-mined`;
  const file = textOption(context.values, "out") ?? `${suite}.eval-drafts.json`;
  const override = surrogateSaltOverride(context);
  const drafts = draftsOf(miner.samples(DRAFTED_BUCKETS), {
    suite,
    target,
    withInput: flagOption(context.values, "show-text"),
    surrogatesOf: (record) => {
      const salt = surrogateSaltOf(record.application.name, override);
      const trace = { salt, tenantId: record.tenantId, traceId: record.executionId };
      return { salt, surrogates: createSurrogates(trace) };
    },
  });
  writeOutputFile(context, file, `${JSON.stringify(drafts, null, 2)}\n`);
  context.say(`${String(drafts.drafts.length)} drafts (never approved cases) → ${file}`);
  return file;
}

export async function evalMineTracesCommand(context: CommandContext): Promise<CommandOutcome> {
  const now = new Date();
  const reading: Reading = {
    from: sinceOf(context, now),
    to: untilOf(context),
    workflow: textOption(context.values, "workflow"),
    includeRunning: flagOption(context.values, "include-running"),
    tenantId: tenantOf(context),
  };
  const miner = new Miner({ now, showText: flagOption(context.values, "show-text") });
  const labels = textOption(context.values, "export-judge-labels");
  const lines: string[] = [];
  const onDisagreement =
    labels === undefined
      ? undefined
      : (found: ExecutionHistoryRecord, signal: Signal): void => {
          lines.push(disagreementLineOf(found, signal));
        };
  const spins: ExecutionSpinFinding[] = [];
  for await (const record of recordsOf(context, reading)) {
    miner.add(record, onDisagreement);
    spins.push(...recordSpinsOf(record));
  }
  const mined = miner.report();
  const limit = limitOf(context);
  const report = shortened(mined, limit);
  const created: string[] = [];
  if (labels !== undefined) {
    writeOutputFile(context, labels, lines.map((line) => `${line}\n`).join(""));
    created.push(labels);
  }
  if (flagOption(context.values, "promote-drafts"))
    created.push(writeDrafts(context, miner, reading));
  if (flagOption(context.values, "propose-intents"))
    created.push(...writeIntentDrafts(context, mined, now));
  for (const line of [...linesOf(report), ...spinLinesOf(spins, limit)]) context.say(line);
  return { result: { ...report, ...spinPartOf(spins) }, created };
}
