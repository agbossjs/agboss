import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  certifiedJudgeOf,
  checkEvalSuite,
  isDeclarativeJudge,
  isKebabCase,
  loadEvalSuites,
  modelJudgesOf,
  SpendMeter,
  type CertifiedJudge,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import { JudgeGateProfile } from "@agboss/core/eval";
import { loadCliApplication, type CliApplication } from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { analyse } from "./approve-analysis.js";
import { blockOf, coverageProblemsOf } from "./judge-gate-cli.js";
import { unapprovedFixturesError } from "./judge-gate-errors.js";
import { fixturesFileOf, requireSignedFixtures } from "./judge-gate-fixtures.js";
import { maxSpendOf, maxTokensOf, suiteOf } from "./run-options.js";
import { buildOf, meterOf } from "./run-shared.js";
import { writeAtomically } from "./ui/atomic-write.js";

/**
 * `agboss eval certify --suite <name> --out <dir>` (#1664): the strict Judge Gate over the model judges of a suite, each as `scoreSample`
 * would run it on the suite's workflow, and one certificate file for each that is reliable. No cached verdict is read: a certificate is
 * always paid for. A judge's older file is removed before anything is checked, so whatever stops the command leaves none that is stale.
 */

const COMMAND = "eval certify";

type Judges = ReturnType<typeof modelJudgesOf>;

/** What most file systems take as a name, less what an atomic write adds to it. */
const MAX_NAME_BYTES = 255 - 17;

/**
 * The certificate file of a judge for a workflow. A workflow's name is kebab-case with no dot, a judge's may be any text: only a kebab-case
 * one names a file, so no two pairs share one (not by case either) and none lies outside `dir`.
 */
function certificateFileOf(dir: string, judge: string, workflow: string): string {
  const name = `${judge}.${workflow}.json`;
  if (isKebabCase(judge) && Buffer.byteLength(name) <= MAX_NAME_BYTES) return join(dir, name);
  throw new CliError(
    "language",
    "eval.judge-name-no-file",
    `judge ${JSON.stringify(judge)}: its certificate would be ${JSON.stringify(name)}, and that is no safe file name`,
    { hint: 'give it a short kebab-case name: @Judge({ name: "tone-judge" })' },
  );
}

/** The judges a certificate can cover; one that asks the model in its own code is named, and refused when there is no other. */
function certifiableOf(context: CommandContext, found: FoundEvalSuite, judges: Judges): Judges {
  const certifiable = judges.filter(({ meta }) => isDeclarativeJudge(meta));
  const inCode = judges.filter((one) => !certifiable.includes(one)).map(({ meta }) => meta.name);
  const advice = `${inCode.join(", ")}: the class asks the model itself, and a certificate covers only a judge declared as @Judge({ model, prompt })`;
  if (certifiable.length === 0)
    throw new CliError(
      "eval-blocked",
      "eval.nothing-to-certify",
      inCode.length === 0
        ? `${found.name} has no judge with a model: a judge decided by code alone needs no certificate`
        : advice,
    );
  if (inCode.length > 0) context.warn(`not certified — ${advice}`);
  return certifiable;
}

/** The workflow whose runs the judges score: the suite's. */
function workflowNameOf(loaded: CliApplication, found: FoundEvalSuite, start: unknown): string {
  const workflow = loaded.starts.find((one) => one.component === start)?.workflow;
  if (workflow !== undefined) return workflow;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `${found.name} is a suite of one node: a judge is certified for the runs of a workflow, by a suite of its start`,
  );
}

/** Refuses judges whose fixtures are too few for the strict gate or are not the signed ones, before a model is called. */
async function requireFixtures(
  context: CommandContext,
  found: FoundEvalSuite,
  judges: Judges,
): Promise<void> {
  const analysed = await analyse(context, COMMAND);
  requireSignedFixtures(
    found.file,
    judges.map(({ meta }) => meta.name),
    analysed.surfaces,
  );
  const problems = coverageProblemsOf(analysed, found, judges, JudgeGateProfile.Strict);
  if (problems.length > 0) throw unapprovedFixturesError(problems);
}

/** A judge the gate ran, with what it said. */
type Verdict = CertifiedJudge & { readonly judge: string };

/** Why the command ends red: the limit it reached, else the first judge that is not reliable. */
function failureOf(verdicts: readonly Verdict[], meter: SpendMeter): CliError | undefined {
  const refused = verdicts.filter((one) => one.certificate === undefined).map((one) => one.judge);
  if (refused.length === 0) return undefined;
  const { exceeded, spentUsd, spentTokens } = meter.report();
  if (exceeded === undefined) return blockOf(verdicts);
  return new CliError(
    "eval-blocked",
    "eval.budget-exceeded",
    `--max-${exceeded} was reached ($${spentUsd.toFixed(4)}, ${String(spentTokens)} tokens spent): no certificate was written for ${refused.join(", ")}`,
  );
}

/** Runs the judges one after the other and writes the certificate of each that is reliable. */
async function certifiedAll(
  context: CommandContext,
  parts: {
    readonly loaded: CliApplication;
    readonly found: FoundEvalSuite;
    readonly judges: Judges;
    readonly workflow: string;
    readonly dir: string;
    readonly meter: SpendMeter;
  },
) {
  const { loaded, found, judges, workflow, dir, meter } = parts;
  const verdicts: Verdict[] = [];
  const created: string[] = [];
  const built = await buildOf(context, loaded.application, undefined);
  try {
    for (const { cls, meta } of judges) {
      const done = await certifiedJudgeOf(built, {
        ...{ judge: cls, workflow, meter },
        fixtures: fixturesFileOf(found.file, meta.name).fixtures,
        options: { processEnv: context.io.env },
        now: new Date(),
      });
      if (done === undefined) throw new Error(`${meta.name} has no criterion to certify`);
      verdicts.push({ ...done, judge: meta.name });
      if (done.certificate === undefined) continue;
      const file = certificateFileOf(dir, meta.name, workflow);
      writeAtomically(file, `${JSON.stringify(done.certificate, null, 2)}\n`);
      created.push(file);
      const kappa = done.certificate.agreementScore.toFixed(2);
      context.say(`certified ${meta.name} for ${workflow} (κ ${kappa}): ${file}`);
    }
  } finally {
    await built.app.close();
  }
  return { verdicts, created };
}

export async function evalCertifyCommand(context: CommandContext): Promise<CommandOutcome> {
  const out = textOption(context.values, "out");
  if (out === undefined)
    throw usageError(COMMAND, "usage.option-missing", "option --out <dir> is required");
  const limits = { maxSpendUsd: maxSpendOf(context), maxTokens: maxTokensOf(context) };
  const meter = meterOf(limits) ?? new SpendMeter();
  const loaded = await loadCliApplication(context);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  const meta = checkEvalSuite(loaded.application, found.suite);
  const workflow = workflowNameOf(loaded, found, meta.start);
  const judges = certifiableOf(context, found, modelJudgesOf(meta));
  const dir = resolve(context.io.cwd, out);
  const older = judges.map(({ meta: judge }) => certificateFileOf(dir, judge.name, workflow));
  for (const file of older) rmSync(file, { force: true });
  await requireFixtures(context, found, judges);
  const parts = { loaded, found, judges, workflow, dir, meter };
  const { verdicts, created } = await certifiedAll(context, parts);
  const failure = failureOf(verdicts, meter);
  if (failure !== undefined) throw failure;
  const { spentUsd, spentTokens } = meter.report();
  const certificates = verdicts.map(({ judge, certificate }) => ({ judge, certificate }));
  return {
    result: { suite: found.name, workflow, certificates, spentUsd, spentTokens },
    created,
    warnings: verdicts.flatMap((one) => one.report.warnings.map((w) => `${one.judge}: ${w}`)),
  };
}
