import { readFileSync, writeSync } from "node:fs";
import type { HoldoutCase } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../cli/context.js";
import { passRateOfHidden, preparedOf } from "./holdout-hidden-run.js";

/**
 * The entry of the child process the hidden evaluation runs in (#1468, AC2). The parent starts it with an environment built from
 * an allow-list, a private folder as its cwd, HOME and TMPDIR, no stdout or stderr, and the request on stdin (the cases never
 * pass through an argument): one JSON object of the options and the hidden cases. The only thing it says is the pass rate, on
 * file descriptor 3 — never a case, a name or a message. It loads the application and the suite here, in a process nothing of
 * the parent's (an exporter's singleton, a tracer, a logger) lives in. Any failure is an exit code and no output.
 */

interface Request {
  readonly values: OptionValues;
  readonly suite: string;
  readonly cases: readonly HoldoutCase[];
}

const sink = { write: (): boolean => true };

async function main(): Promise<void> {
  const request = JSON.parse(readFileSync(0, "utf8")) as Request;
  const context: CommandContext = {
    command: "eval run",
    values: request.values,
    positionals: [],
    json: false,
    io: { stdout: sink, stderr: sink, env: process.env, cwd: process.cwd() },
    say: () => undefined,
    warn: () => undefined,
  };
  const prepared = await preparedOf(context, request.suite, request.cases);
  const rate = await passRateOfHidden(context, prepared);
  writeSync(3, JSON.stringify({ passed: rate.passed, total: rate.total }));
}

main().then(
  () => process.exit(0),
  () => process.exit(1),
);
