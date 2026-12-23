import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext, CommandHandler } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import { testEnvOf, testOptionsOf, type TestOptions } from "./options.js";
import { linesOf, NOTHING_PROVED, type Proved } from "./prove.js";
import { runProofs } from "./run-proofs.js";
import { runVitest } from "./run-vitest.js";
import { summariesOf, unprovenOf, violationCountOf, type Summaries } from "./summaries.js";
import { projectRootOf, resolveTargets } from "./targets.js";
import { reportOf, type TestReport } from "./vitest-json.js";

/**
 * `agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--fuzz] [--chaos] [--seed <n>] [--timeout <ms>]`
 * (#1625): the project's vitest run, reported as one envelope. The runner's own output goes to stderr; stdout carries
 * only the envelope. The cassette mode and the component to record anew reach the tests as `AGBOSS_VCR_MODE` and
 * `AGBOSS_VCR_TARGETS` (#1622), the fuzz and chaos suites' switches as `AGBOSS_FUZZ`, `AGBOSS_FUZZ_SEED` and
 * `AGBOSS_CHAOS` (#1623): the contract of `@agboss/core/testing`. A workflow with no test is fuzzed, or its recovery
 * verified, without the runner (`run-proofs.ts`).
 */

/** What both parts of the command share: where it runs, on which environment, and where what they print goes. */
interface Place {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forward: (text: string) => void;
}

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
  { root, env, forward }: Place,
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

/** The envelope's `fuzz` and `chaos`: each only when its flag is given. */
const proofResultOf = ({ fuzz, chaos, seed }: TestOptions, found: Summaries): object => ({
  ...(fuzz ? { fuzz: { ...(seed === undefined ? {} : { seed }), runs: found.fuzz } } : {}),
  ...(chaos ? { chaos: { runs: found.chaos } } : {}),
});

/** The proofs of the workflows no test covers, in what is left of the time. */
async function runUntested(
  context: CommandContext,
  { root, env, forward }: Place,
  untested: readonly ComponentTarget[],
  { fuzz, chaos, seed, timeout }: TestOptions,
  started: number,
): Promise<Proved> {
  if (untested.length === 0) return NOTHING_PROVED;
  const targets = untested.map(({ name, className, file }) => ({ name, className, file }));
  const proved = await runProofs(
    { application: applicationPathOf(context).file, targets, fuzz, chaos, seed },
    {
      cwd: root,
      env,
      forward,
      timeoutMs:
        timeout === undefined ? undefined : Math.max(1, timeout - (performance.now() - started)),
    },
  );
  if (proved === undefined) throw late(timeout);
  return proved;
}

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

export const handle: CommandHandler = async (context) => {
  const root = projectRootOf(context.io.cwd);
  const options = testOptionsOf(context.values);
  const { vcr, fuzz, chaos } = options;
  const { filters, untested } = resolveTargets(
    root,
    context.io.cwd,
    context.positionals,
    () => applicationPathOf(context).file,
    fuzz || chaos,
  );
  const started = performance.now();
  const place: Place = {
    root,
    env: testEnvOf(context.io.env, options),
    forward: (text) => context.io.stderr.write(text),
  };
  // no filter means every test: when only workflows without one were named, the runner has nothing to run
  const ran =
    filters.length === 0 && untested.length > 0
      ? NOTHING_RAN
      : await runTests(place, filters, options.timeout);
  const proved = await runUntested(context, place, untested, options, started);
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
      ...proofResultOf(options, found),
      targets: context.positionals,
    },
    warnings: unprovenOf(options, found),
  };
  const violations = violationCountOf(found.fuzz) + violationCountOf(found.chaos);
  const isGreen = totals.failed === 0 && ran.isGreen && violations === 0;
  return isGreen ? outcome : { ...outcome, failure: failedOf(report, found, violations) };
};
