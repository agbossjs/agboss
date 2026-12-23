import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applicationPathOf } from "../cli/application-path.js";
import {
  flagOption,
  textOption,
  type CommandHandler,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { projectRootOf, resolveTargets } from "./targets.js";
import {
  CHAOS_VARIABLE,
  FUZZ_VARIABLE,
  SEED_VARIABLE,
  SUMMARY_FILE_VARIABLE,
  summariesOf,
  violationCountOf,
} from "./summaries.js";
import { reportOf, type TestReport } from "./vitest-json.js";

/**
 * `agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--timeout <ms>]` (#1625): the project's vitest run,
 * reported as one envelope. The runner's own output goes to stderr; stdout carries only the envelope. The
 * cassette mode and the component to record anew reach the tests as `AGBOSS_VCR_MODE` and `AGBOSS_VCR_TARGETS`
 * (#1622), the contract of `@agboss/core/testing`.
 */

interface RunResult {
  readonly report: string | undefined;
  readonly summaries: string | undefined;
  readonly timedOut: boolean;
  readonly status: number | null;
}

/** Runs the project's vitest with the JSON reporter; its console goes to `forward`. */
function runVitest(
  root: string,
  filters: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  forward: (text: string) => void,
): Promise<RunResult> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-test-"));
  const outputFile = join(dir, "report.json");
  const summaryFile = join(dir, "summaries.jsonl");
  const bin = join(
    createRequire(join(root, "package.json")).resolve("vitest/package.json"),
    "..",
    "vitest.mjs",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [bin, "run", "--reporter=json", `--outputFile=${outputFile}`, ...filters],
      {
        cwd: root,
        env: { ...env, [SUMMARY_FILE_VARIABLE]: summaryFile },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);
    const pass = (chunk: Buffer): void => {
      forward(chunk.toString("utf8"));
    };
    child.stdout.on("data", pass);
    child.stderr.on("data", pass);
    child.on("error", (error) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      const report = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : undefined;
      const summaries = existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : undefined;
      rmSync(dir, { recursive: true, force: true });
      resolve({ report, summaries, timedOut, status });
    });
  });
}

/** The `--timeout` in milliseconds; a usage error for anything but a positive whole number. */
function timeoutOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const ms = Number(text);
  if (!Number.isInteger(ms) || ms <= 0)
    throw usageError(
      "test",
      "usage.option-value",
      `option --timeout needs a positive number of milliseconds, got ${text}`,
    );
  return ms;
}

/** The `--seed`: a whole number from 0 (the fuzzers' own rule), else a usage error. */
function seedOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed) || seed < 0)
    throw usageError(
      "test",
      "usage.option-value",
      `option --seed needs a whole number from 0, got ${text}`,
    );
  return String(seed);
}

export const handle: CommandHandler = async (context) => {
  const root = projectRootOf(context.io.cwd);
  const vcr = textOption(context.values, "vcr");
  const node = textOption(context.values, "vcr-node");
  const seed = seedOf(textOption(context.values, "seed"));
  const fuzz = flagOption(context.values, "fuzz");
  const chaos = flagOption(context.values, "chaos");
  const timeout = timeoutOf(textOption(context.values, "timeout"));
  const { filters } = resolveTargets(
    root,
    context.io.cwd,
    context.positionals,
    () => applicationPathOf(context).file,
  );
  const env: NodeJS.ProcessEnv = {
    ...context.io.env,
    ...(vcr === undefined ? {} : { AGBOSS_VCR_MODE: vcr }),
    ...(node === undefined ? {} : { AGBOSS_VCR_TARGETS: node }),
    ...(fuzz ? { [FUZZ_VARIABLE]: "1" } : {}),
    ...(seed === undefined ? {} : { [SEED_VARIABLE]: seed }),
    ...(chaos ? { [CHAOS_VARIABLE]: "1" } : {}),
  };
  // replay answers every call from the cassettes: no component is recorded anew, whatever the environment says
  if (vcr === "replay") delete env.AGBOSS_VCR_TARGETS;
  const ran = await runVitest(root, filters, env, timeout, (text) => context.io.stderr.write(text));
  if (ran.timedOut)
    throw new CliError(
      "gate",
      "tests.failed",
      `the tests did not end within ${String(timeout)} ms`,
    );
  const report: TestReport | undefined =
    ran.report === undefined ? undefined : reportOf(ran.report, root);
  if (report === undefined)
    throw new CliError(
      "gate",
      "tests.failed",
      `the test runner exited ${String(ran.status)} and wrote no report`,
      {
        hint: "its output is on stderr",
      },
    );
  const { totals } = report;
  context.say(
    `${String(totals.passed)} passed, ${String(totals.failed)} failed, ${String(totals.skipped)} skipped in ${String(report.files.length)} files`,
  );
  const summaries = summariesOf(ran.summaries);
  const result = {
    ...report,
    ...(vcr === undefined ? {} : { vcr }),
    ...(fuzz
      ? { fuzz: { ...(seed === undefined ? {} : { seed: Number(seed) }), runs: summaries.fuzz } }
      : {}),
    ...(chaos ? { chaos: { runs: summaries.chaos } } : {}),
    targets: context.positionals,
  };
  const outcome: CommandOutcome = { result };
  const found =
    (fuzz ? violationCountOf(summaries.fuzz) : 0) + (chaos ? violationCountOf(summaries.chaos) : 0);
  if (totals.failed === 0 && ran.status === 0 && found === 0) return outcome;
  const message =
    totals.failed === 0 && found > 0
      ? `${String(found)} fuzz or chaos violations`
      : `${String(totals.failed)} tests failed`;
  return {
    ...outcome,
    failure: new CliError("gate", "tests.failed", message, {
      details: {
        failures: report.failures,
        ...(found === 0 ? {} : { fuzz: summaries.fuzz, chaos: summaries.chaos }),
      },
    }),
  };
};
