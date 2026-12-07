import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJudgeFixtures, type EvalLabel, type JudgeFixture } from "@agboss/core/eval";
import {
  calibrationLabelsOf,
  liveTraceRecordsOf,
  traceScoresOf,
  type LiveTraceRecord,
  type TraceScoreEntry,
} from "@agboss/core/internal";
import type { CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";

/**
 * File and directory readers for `agboss eval calibrate` (#871 AC3): labels (single JSONL file or
 * directory of `.jsonl` files, refusing symbolic links), saved `score-traces` JSONL, exported
 * execution records for `--live --traces`, and held-out/dev `JudgeFixture` JSONL files.
 */

export const labelsInvalid = (file: string, why: string): CliError =>
  new CliError("usage", "eval.labels-invalid", `${file} is not a labels file: ${why}`);

function readSingleLabelsFile(fullPath: string, label: string): readonly EvalLabel[] {
  const read = calibrationLabelsOf(readFileSync(fullPath, "utf8"));
  if (read.kind === "invalid")
    throw labelsInvalid(label, `line ${String(read.line)}: ${read.reason}`);
  return read.labels;
}

/** Reads a single labels JSONL file or every `.jsonl` regular file in a directory (refuses symlinks). */
export function readLabelsSource(context: CommandContext, fileOrDir: string): readonly EvalLabel[] {
  const full = resolve(context.io.cwd, fileOrDir);
  let stats;
  try {
    stats = lstatSync(full);
  } catch {
    throw new CliError("usage", "eval.labels-not-found", `no labels file at ${fileOrDir}`);
  }
  if (stats.isSymbolicLink())
    throw labelsInvalid(fileOrDir, "symbolic links are refused for labels");
  if (!stats.isDirectory()) return readSingleLabelsFile(full, fileOrDir);
  const names = readdirSync(full).filter((name) => name.endsWith(".jsonl"));
  const all: EvalLabel[] = [];
  for (const name of names) {
    const entry = join(full, name);
    if (lstatSync(entry).isSymbolicLink())
      throw labelsInvalid(join(fileOrDir, name), "symbolic links are refused for labels");
    all.push(...readSingleLabelsFile(entry, join(fileOrDir, name)));
  }
  return all;
}

/** Reads a `score-traces` JSONL file for offline `--traces` calibration. */
export function readTraceScoresFile(
  context: CommandContext,
  file: string,
): readonly TraceScoreEntry[] {
  let content: string;
  try {
    content = readFileSync(resolve(context.io.cwd, file), "utf8");
  } catch {
    throw new CliError("usage", "eval.traces-not-found", `no traces file at ${file}`);
  }
  const read = traceScoresOf(content);
  if (read.kind === "invalid")
    throw new CliError(
      "usage",
      "eval.traces-invalid",
      `${file} is not a trace-scores file: line ${String(read.line)}: ${read.reason}`,
    );
  return read.scores;
}

/** Reads exported `ExecutionHistoryRecord` JSONL lines for `--live --traces`, failing closed on verdict-only or compacted lines. */
export function readLiveTracesFile(
  context: CommandContext,
  file: string,
): readonly LiveTraceRecord[] {
  let content: string;
  try {
    content = readFileSync(resolve(context.io.cwd, file), "utf8");
  } catch {
    throw new CliError("usage", "eval.traces-not-found", `no traces file at ${file}`);
  }
  const read = liveTraceRecordsOf(content);
  if (read.kind === "no-judged")
    throw new CliError("eval-blocked", "eval.calibrate-no-judged", read.reason);
  if (read.kind === "invalid")
    throw new CliError(
      "usage",
      "eval.traces-invalid",
      `${file} is not an exported traces file: line ${String(read.line)}: ${read.reason}`,
    );
  return read.records;
}

/** Reads a `JudgeFixture` JSONL file for `--live --fixtures`. */
export function readFixturesFile(context: CommandContext, file: string): readonly JudgeFixture[] {
  let content: string;
  try {
    content = readFileSync(resolve(context.io.cwd, file), "utf8");
  } catch {
    throw new CliError("usage", "eval.fixtures-not-found", `no fixtures file at ${file}`);
  }
  const read = readJudgeFixtures(content);
  if (read.kind === "invalid")
    throw new CliError(
      "usage",
      "eval.fixtures-invalid",
      `${file} is not a judge fixtures file: line ${String(read.line)}: ${read.reason}`,
    );
  return read.fixtures;
}
