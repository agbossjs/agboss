import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext, CommandHandler } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { proofJobOf, runJob, UNMOCKED, type ProofJob, type ProofPlace } from "./direct-proofs.js";
import { testEnvOf, testOptionsOf, type TestOptions } from "./options.js";
import { linesOf, type Proved } from "./prove.js";
import { runVitest } from "./run-vitest.js";
import {
  missingOf,
  summariesOf,
  unverifiedOf,
  violationCountOf,
  type Summaries,
} from "./summaries.js";
import { projectRootOf, resolveTargets, type ResolvedTargets } from "./targets.js";
import { reportOf, type TestReport } from "./vitest-json.js";

/**
 * `agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--fuzz] [--chaos] [--seed <n>] [--timeout <ms>] [--profile <list>]`
 * (#1625): the project's vitest run, reported as one envelope. The runner's own output goes to stderr; stdout carries
 * only the envelope. The cassette mode and the component to record anew reach the tests as `AGBOSS_VCR_MODE` and
 * `AGBOSS_VCR_TARGETS` (#1622), the profile of the tests that name none as `AGBOSS_TEST_PROFILE`, the fuzz and chaos suites' switches as `AGBOSS_FUZZ`, `AGBOSS_FUZZ_SEED` and
 * `AGBOSS_CHAOS` (#1623): the contract of `@agboss/core/testing`. A workflow with no test, or whose tests make no such
 * proof, is fuzzed, or its recovery verified, without the runner (`direct-proofs.ts`). Exit 0 under a flag means that
 * nothing it asked for failed: a flag nothing answered is exit 7, and a workflow with no seam for `--chaos` to hold is told
 * as such, in its run and in `warnings`.
 */

/** What the project's tests gave. */
interface Ran {
  readonly report: TestReport;
  readonly summaries: Summaries;
  readonly isGreen: boolean;
}

const NOTHING_RAN: Ran = {
  report: { files: [], failures: [], totals: { passed: 0, failed: 0, skipped: 0 } },
  summaries: { fuzz: [], chaos: [] },
  isGreen: true,
};

const late = (timeout: number | undefined): CliError =>
  new CliError("gate", "tests.failed", `the tests did not end within ${String(timeout)} ms`);

/** The runner's report and the summaries its suites wrote; a run with no report, or past its time, is `tests.failed`. */
async function runTests(
  { root, env, forward }: ProofPlace,
  filters: readonly string[],
  timeout: number | undefined,
): Promise<Ran> {
  const ran = await runVitest(root, filters, env, timeout, forward);
  if (ran.timedOut) throw late(timeout);
  const report = ran.report === undefined ? undefined : reportOf(ran.report, root);
  if (report === undefined)
    throw new CliError(
      "gate",
      "tests.failed",
      `the test runner exited ${String(ran.status)} and wrote no report`,
      { hint: "its output is on stderr" },
    );
  return { report, summaries: summariesOf(ran.summaries), isGreen: ran.status === 0 };
}

/** The runner's report with the proofs that could not be made among its failures. */
const withProofs = (report: TestReport, { failures }: Proved): TestReport => ({
  files: report.files,
  failures: [...report.failures, ...failures],
  totals: { ...report.totals, failed: report.totals.failed + failures.length },
});

/** What the suites and the proofs found, by flag: nothing for a flag not given. */
const foundOf = ({ fuzz, chaos }: TestOptions, suites: Summaries, proved: Proved): Summaries => ({
  fuzz: fuzz ? [...suites.fuzz, ...proved.fuzz] : [],
  chaos: chaos ? [...suites.chaos, ...proved.chaos] : [],
});

/** The envelope's `fuzz` and `chaos`, each only when its flag is given, and the profile named, or the one the direct proofs of `job` ran on. */
const proofResultOf = (
  { fuzz, chaos, seed, profile }: TestOptions,
  found: Summaries,
  job: ProofJob | undefined,
): object => ({
  ...(job === undefined && profile === undefined ? {} : { profile: profile ?? "test" }),
  ...(fuzz ? { fuzz: { ...(seed === undefined ? {} : { seed }), runs: found.fuzz } } : {}),
  ...(chaos ? { chaos: { runs: found.chaos } } : {}),
});

/** What the envelope warns of: the actions' own code ran, and which workflows `--chaos` says nothing about. */
function warningsOf(job: ProofJob | undefined, { chaos }: Summaries): readonly string[] {
  const unverified = unverifiedOf(chaos);
  return [
    ...(job?.chaos === true ? [UNMOCKED] : []),
    ...(unverified.length === 0
      ? []
      : [
          `--chaos verified nothing of ${unverified.join(", ")}: no Idempotency seam to hold (Idempotency.runOnce / sendOnce protects an effect that must happen once)`,
        ]),
  ];
}

/**
 * The flags nothing answered: no run, and no failure that says why. Every workflow asked for was proved by a suite or
 * directly (`proofJobOf`), so there was none: the target is a file.
 */
function unansweredOf(asked: TestOptions, found: Summaries, proved: Proved): readonly string[] {
  const { failures } = proved;
  // a suite may choose its own profile: it does not answer for one named here
  const missing = missingOf(asked, asked.profile === undefined ? found : proved);
  const isTold = (flag: string): boolean => failures.some((one) => one.test.endsWith(` ${flag}`));
  return [...(missing.fuzz ? ["--fuzz"] : []), ...(missing.chaos ? ["--chaos"] : [])].filter(
    (flag) => !isTold(flag),
  );
}

/** Exit 7: a flag asked for a proof and none was made. */
const unproven = (flags: readonly string[]): CliError =>
  new CliError(
    "gate",
    "test.unproven",
    `${flags.join(" and ")}: nothing was verified: no test that ran makes this proof and no workflow was named`,
    { hint: "name a workflow (agboss test <workflow> --fuzz), or no target for every workflow" },
  );

/** Exit 7: a test or a proof failed, or one of them found a violation. */
function failedOf(report: TestReport, found: Summaries, violations: number): CliError {
  const { failed } = report.totals;
  const message =
    failed === 0 && violations > 0
      ? `${String(violations)} fuzz or chaos violations`
      : `${String(failed)} tests failed`;
  return new CliError("gate", "tests.failed", message, {
    details: { failures: report.failures, ...(violations === 0 ? {} : found) },
  });
}

/** What makes the command fail: a red test or proof, a violation, else a flag nothing answered. */
function failureOf(
  options: TestOptions,
  ran: Ran,
  proved: Proved,
  report: TestReport,
): CliError | undefined {
  const found = foundOf(options, ran.summaries, proved);
  const violations = violationCountOf(found.fuzz) + violationCountOf(found.chaos);
  if (report.totals.failed > 0 || !ran.isGreen || violations > 0)
    return failedOf(report, found, violations);
  const unanswered = unansweredOf(options, found, proved);
  return unanswered.length === 0 ? undefined : unproven(unanswered);
}

/** What is asked for: the tests to run and the workflows to prove. */
function targetsOf(
  context: CommandContext,
  root: string,
  { fuzz, chaos }: TestOptions,
): ResolvedTargets {
  const { positionals, io } = context;
  const applicationFile = (): string => applicationPathOf(context).file;
  const isProving = fuzz || chaos;
  // every workflow the application runs: with none set, no test is run for an answer that cannot be given
  if (isProving && positionals.length === 0) applicationFile();
  return resolveTargets(root, io.cwd, positionals, applicationFile, isProving);
}

export const handle: CommandHandler = async (context) => {
  const root = projectRootOf(context.io.cwd);
  const options = testOptionsOf(context.values);
  const { vcr } = options;
  const targets = targetsOf(context, root, options);
  const started = performance.now();
  const place: ProofPlace = {
    root,
    env: testEnvOf(context.io.env, options),
    forward: (text) => context.io.stderr.write(text),
  };
  // no filter means every test: when only workflows without one were named, the runner has nothing to run
  const ran =
    targets.filters.length === 0 && targets.untested.length > 0
      ? NOTHING_RAN
      : await runTests(place, targets.filters, options.timeout);
  const job = proofJobOf(options, targets, ran.summaries);
  const proved = await runJob(context, place, job, options, started);
  if (proved === undefined) throw late(options.timeout);
  const report = withProofs(ran.report, proved);
  const { totals } = report;
  context.say(
    `${String(totals.passed)} passed, ${String(totals.failed)} failed, ${String(totals.skipped)} skipped in ${String(report.files.length)} files`,
  );
  // what a suite found is in the runner's own output; what the proofs did is said here
  for (const line of linesOf(proved)) context.say(line);
  const found = foundOf(options, ran.summaries, proved);
  const outcome = {
    result: {
      ...report,
      ...(vcr === undefined ? {} : { vcr }),
      ...proofResultOf(options, found, job),
      targets: context.positionals,
    },
    warnings: warningsOf(job, found),
  };
  const failure = failureOf(options, ran, proved, report);
  return failure === undefined ? outcome : { ...outcome, failure };
};
