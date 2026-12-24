import { spawnSync } from "node:child_process";

/** The default of `spawnSync` is 1 MiB: a command that prints more is killed and looks like a failure. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export class CheckFailed extends Error {}

/** Runs a command; its output is printed only when it fails (or when `expectFailure` is met). */
export function run(step, command, args, cwd, { expectFailure = false } = {}) {
  console.log(`check:packed › ${step}`);
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CI: "1" },
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  if (result.error !== undefined) throw new CheckFailed(`${step}: ${result.error.message}`);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if ((result.status === 0) === expectFailure) {
    console.error(output);
    throw new CheckFailed(`${step}: ${expectFailure ? "passed, expected to fail" : "failed"}`);
  }
  return output;
}
