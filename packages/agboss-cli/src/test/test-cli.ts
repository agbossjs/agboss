import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applicationPathOf } from "../cli/application-path.js";
import { textOption, type CommandHandler, type CommandOutcome } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { projectRootOf, resolveTargets } from "./targets.js";
import { reportOf, type TestReport } from "./vitest-json.js";

/**
 * `agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--timeout <ms>]` (#1625): the project's vitest run,
 * reported as one envelope. The runner's own output goes to stderr; stdout carries only the envelope. The
 * cassette mode and the component to record anew reach the tests as `AGBOSS_VCR_MODE` and `AGBOSS_VCR_TARGETS`
 * (#1622), the contract of `@agboss/core/testing`.
 */

interface RunResult {
  readonly report: string | undefined;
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
  const bin = join(
    createRequire(join(root, "package.json")).resolve("vitest/package.json"),
    "..",
    "vitest.mjs",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [bin, "run", "--reporter=json", `--outputFile=${outputFile}`, ...filters],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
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
      rmSync(dir, { recursive: true, force: true });
      resolve({ report, timedOut, status });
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

export const handle: CommandHandler = async (context) => {
  const root = projectRootOf(context.io.cwd);
  const vcr = textOption(context.values, "vcr");
  const node = textOption(context.values, "vcr-node");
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
  const result = { ...report, ...(vcr === undefined ? {} : { vcr }), targets: context.positionals };
  const outcome: CommandOutcome = { result };
  return totals.failed === 0 && ran.status === 0
    ? outcome
    : {
        ...outcome,
        failure: new CliError("gate", "tests.failed", `${String(totals.failed)} tests failed`, {
          details: { failures: report.failures },
        }),
      };
};
