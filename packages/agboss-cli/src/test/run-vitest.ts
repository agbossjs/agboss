import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rethrowStop, runChild, type ChildEnd } from "./run-child.js";
import { SUMMARY_FILE_VARIABLE } from "./summaries.js";

/** The project's own vitest as a child process (#1625): its report and the suites' summaries, read from files it writes. */

export interface VitestEnd extends ChildEnd {
  readonly report: string | undefined;
  readonly summaries: string | undefined;
}

const textOf = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, "utf8") : undefined;

/**
 * A filter the runner cannot take for an option of its own: `--update` is the folder `./--update`. Not by a `--` before
 * the filters: vitest drops what follows one, and runs every test.
 */
const asFile = (filter: string): string => (filter.startsWith("-") ? `./${filter}` : filter);

/** Runs the project's vitest with the JSON reporter; its console goes to `forward`. */
export async function runVitest(
  root: string,
  filters: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  forward: (text: string) => void,
): Promise<VitestEnd> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-test-"));
  let end: ChildEnd | undefined;
  try {
    const outputFile = join(dir, "report.json");
    const summaryFile = join(dir, "summaries.jsonl");
    const vitest = createRequire(join(root, "package.json")).resolve("vitest/package.json");
    const bin = join(vitest, "..", "vitest.mjs");
    end = await runChild({
      argv: [bin, "run", "--reporter=json", `--outputFile=${outputFile}`, ...filters.map(asFile)],
      cwd: root,
      env: { ...env, [SUMMARY_FILE_VARIABLE]: summaryFile },
      timeoutMs,
      forward,
    });
    return { ...end, report: textOf(outputFile), summaries: textOf(summaryFile) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (end !== undefined) rethrowStop(end);
  }
}
