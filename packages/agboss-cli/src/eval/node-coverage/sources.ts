import { existsSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { EvalTier } from "@agboss/core/eval";
import { evalRunReportOf } from "@agboss/core/internal";
import { textOption, type CommandContext } from "../../cli/context.js";
import { CliError, usageError } from "../../cli/errors.js";
import { defaultBaselinePathOf } from "../baseline.js";
import { compactBaselineSchema } from "../baseline-schema.js";
import { isCompactBaseline } from "../baseline-read.js";
import { runArtifactInvalid } from "../run-artifact.js";
import { evidenceOfReport, type CaseEvidence } from "./evidence.js";
import type { SuiteEvidence } from "./model.js";

/** Where coverage reads what the suites showed (#867): run artifacts (`--reports`) and the suites' baselines. */

const COMMAND = "eval coverage";

/** A path as the report shows it: relative to the working directory, with `/`. */
const shownOf = (context: CommandContext, file: string): string =>
  relative(context.io.cwd, file).split(sep).join("/");

const regexOf = (segment: string): RegExp =>
  new RegExp(
    `^${segment
      .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
      .replaceAll("*", "[^/]*")
      .replaceAll("?", "[^/]")}$`,
    "u",
  );

/** The files under `dir` that the glob's segments name: `*` and `?` inside a name, `**` for any depth; no link is followed as a folder. */
function walk(dir: string, segments: readonly string[]): readonly string[] {
  const [head, ...rest] = segments;
  if (head === undefined) return [];
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders = entries.filter((entry) => entry.isDirectory());
  if (head === "**")
    return [
      ...(rest.length === 0 ? [] : walk(dir, rest)),
      ...folders.flatMap((entry) => walk(join(dir, entry.name), segments)),
    ];
  const matching = entries.filter((entry) => regexOf(head).test(entry.name));
  return matching.flatMap((entry) => {
    if (rest.length > 0) return entry.isDirectory() ? walk(join(dir, entry.name), rest) : [];
    return entry.isDirectory() ? [] : [join(dir, entry.name)];
  });
}

/** The files a `--reports` glob names, each of them inside the working directory (a link or a `..` that leaves it is refused). */
export function reportFilesOf(context: CommandContext, pattern: string): readonly string[] {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/u).includes(".."))
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --reports needs a glob inside the working directory, got "${pattern}"`,
    );
  const root = realpathSync(context.io.cwd);
  const files = [
    ...walk(
      context.io.cwd,
      pattern.split(/[\\/]/u).filter((one) => one !== "" && one !== "."),
    ),
  ].sort();
  for (const file of files) {
    const real = realpathSync(file);
    if (relative(root, real).startsWith("..") || isAbsolute(relative(root, real)))
      throw usageError(
        COMMAND,
        "usage.option-value",
        `${shownOf(context, file)} leaves the working directory: coverage reads no file outside it`,
      );
  }
  if (files.length === 0)
    throw new CliError("usage", "eval.run-not-found", `no run artifact matches ${pattern}`);
  return files;
}

function parsed(context: CommandContext, file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw runArtifactInvalid(shownOf(context, file), "not JSON");
  }
}

/** The evidence of the run artifacts: one per suite; two artifacts of one suite are refused, never merged. */
export function artifactEvidenceOf(
  context: CommandContext,
  files: readonly string[],
): readonly SuiteEvidence[] {
  const bySuite = new Map<string, SuiteEvidence>();
  for (const file of files) {
    const shown = shownOf(context, file);
    const read = evalRunReportOf(parsed(context, file));
    if (read.kind === "invalid") throw runArtifactInvalid(shown, read.reason);
    const { report } = read;
    const before = bySuite.get(report.suite);
    if (before !== undefined)
      throw new CliError(
        "usage",
        "eval.run-ambiguous",
        `${before.file} and ${shown} are both runs of ${report.suite}: name one`,
      );
    bySuite.set(report.suite, {
      suite: report.suite,
      source: "run-artifact",
      file: shown,
      cases: evidenceOfReport(report),
    });
  }
  return [...bySuite.values()];
}

/** The baseline of a suite as evidence: its `full` section (every case), else its `core` one; none when there is no baseline file. */
export function baselineEvidenceOf(
  context: CommandContext,
  suite: string,
): SuiteEvidence | undefined {
  const shown = defaultBaselinePathOf(context, suite);
  const file = resolve(context.io.cwd, shown);
  if (!existsSync(file)) return undefined;
  const value = parsed(context, file);
  if (!isCompactBaseline(value)) return undefined;
  const read = compactBaselineSchema.safeParse(value);
  if (!read.success)
    throw runArtifactInvalid(
      shown,
      `invalid agboss.eval-baseline: ${read.error.issues[0]?.message ?? ""}`,
    );
  const tier = read.data.sections.full === undefined ? EvalTier.Core : EvalTier.Full;
  const section = read.data.sections[tier];
  if (section === undefined) return undefined;
  return {
    suite,
    source: "baseline",
    file: shown,
    tier,
    cases: Object.fromEntries(
      section.cases.map((one): [string, CaseEvidence] => [
        one.caseId,
        {
          planned: one.planned,
          executed: one.executed,
          skipped: one.skipped,
          passed: one.passed,
          failed: one.failed,
          passAtK: one.passAtK,
          passHatK: one.passHatK,
          cohorts: one.cohorts,
          nodes: one.nodes ?? {},
          branches: one.branches ?? [],
        },
      ]),
    ),
  };
}

/** What coverage reads: the artifacts `--reports` names, else each suite's baseline; the baselines are what the artifacts are compared with. */
export function evidenceOf(
  context: CommandContext,
  suites: readonly string[],
): { readonly evidence: readonly SuiteEvidence[]; readonly previous?: readonly SuiteEvidence[] } {
  const pattern = textOption(context.values, "reports");
  const baselines = suites.flatMap((suite) => baselineEvidenceOf(context, suite) ?? []);
  if (pattern === undefined) return { evidence: baselines };
  const artifacts = artifactEvidenceOf(context, reportFilesOf(context, pattern));
  const covered = new Set(artifacts.map((one) => one.suite));
  return {
    evidence: [...artifacts, ...baselines.filter((one) => !covered.has(one.suite))],
    previous: baselines.filter((one) => covered.has(one.suite)),
  };
}
