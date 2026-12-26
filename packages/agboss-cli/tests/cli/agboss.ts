import { spawn } from "node:child_process";
import type { CliIo } from "../../src/cli/context.js";
import { runCli } from "../../src/cli/run-cli.js";

/** One `agboss` call in-process: its exit code and everything it wrote. */
export interface AgbossCall {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The CLI's own fixtures (`cli/…`) or a workflow of the framework's tests (`test-workflow/…`). */
export const fixture = (name: string): string =>
  new URL(
    name.startsWith("cli/") ? `../fixtures/${name}` : `../../../agboss/tests/fixtures/${name}`,
    import.meta.url,
  ).pathname;

/** The `gates.yaml` line that lets the aliases of `test-workflow/test.workflow.ts` through a protected or release gate (#1461). */
export const DESK_ALIASES_ALLOWED = `models:
  allowUnpinnedAliases:
    - { model: test/researcher, reason: a test model }
    - { model: test/coder, reason: a test model }
    - { model: typesafe/jev-1.13, reason: a test model }
`;

/**
 * The config-folder variables of this test (set to a temp folder by `tests/isolate-config.ts`), so a call never
 * reaches the developer's real `~/.config/agboss`; the `env` of a test overrides them. The temp folder
 * variables go too (`tests/setup/private-tmpdir.ts` of the core: the folder of this test file, removed with
 * it), so what a child process makes in its temp folder is removed with the file.
 */
export const isolatedConfigEnv = (): NodeJS.ProcessEnv => ({
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  APPDATA: process.env.APPDATA,
});

/** `agboss <argv…>` with no API key (unless `env` gives one) and no terminal; TypeScript is already compiled by vitest. */
export async function agboss(
  argv: readonly string[],
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = {},
  stdinIsTTY = false,
  extra: Pick<CliIo, "supplyChain" | "fetch" | "remote"> = {},
): Promise<AgbossCall> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    env: { ...isolatedConfigEnv(), ...env },
    cwd,
    stdinIsTTY,
    registerTypeScript: false,
    ...extra,
  });
  return { code, stdout, stderr };
}

const main = new URL("../../src/cli/main.ts", import.meta.url).pathname;

/**
 * `agboss <argv…>` from source in a child process, as a user runs it: tsx registered, so every
 * module of a project is seen (an in-process call sees only its component files — enough for one
 * workflow, not for flow-patterns' shared DTOs and channel roles, #489). The environment is `PATH`
 * and `env` only: no API key, no terminal.
 */
export function agbossProcess(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<AgbossCall> {
  // asynchronous on purpose: a synchronous child holds the test worker's event loop for its whole run, and
  // vitest's fixed 60 s worker-to-main RPC timeout fails the run ("Timeout calling onTaskUpdate") once a few
  // such calls follow one another without the loop turning
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", main, ...argv], {
      cwd,
      env: { PATH: process.env.PATH, NO_COLOR: "1", ...isolatedConfigEnv(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        code: status ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

/** The `--json` envelope on stdout (throws when stdout is not exactly one JSON value). */
export const envelope = (call: AgbossCall): Record<string, unknown> =>
  JSON.parse(call.stdout) as Record<string, unknown>;

/**
 * The same for an application that sits ABOVE the fixtures' own `eval-suites/` folders (`fixtures/cli/parts.workflow.ts`):
 * the suite files are found under the application's folder, so the eval-suites check runs too (#396 PR 2).
 */
export const CHECKS_RUN_WITH_SUITES =
  "assembly, components, application, statelessness, effects, prompts, eval-suites, types";

/** The checks `agboss check` runs on every workflow (#261: the application's warnings too). */
export const CHECKS_RUN =
  "assembly, components, application, statelessness, effects, prompts, types";

/** The assembly warning of an application on the built-in in-memory cost ledger (#261), as printed. */
export const ledgerWarning = (file: string): string =>
  `warning: ${file} application.in-memory-cost-ledger in-memory cost ledger: each application instance counts budgets on its own and the counters reset on restart\n`;

/** What a start's worst case in seconds and output tokens says (#1462): the figures and how they are made up. */
interface BoundsFixture {
  readonly seconds: number;
  readonly readable: string;
  readonly tokens: number;
  readonly madeUp: string;
}

/** The line of what the figures leave out, once under a report's starts (#1462). */
export const NOT_COUNTED_LINE =
  "not counted in the seconds and output tokens: the model calls of judges, guardrails, memory compaction and PII detection; a tool's own timeout above 30 s; queue, slot, 429 and claim waits";

/** One start's worst case in `agboss check`'s report (#268 AC5, #1462): one workflow, no children. */
const singleWorstCase = (
  start: string,
  workflow: string,
  steps: number,
  bounds: BoundsFixture,
): string[] => {
  const width = Math.max(
    String(steps).length,
    String(bounds.seconds).length,
    String(bounds.tokens).length,
  );
  const row = (measure: string, total: number | string, madeUp: string): string =>
    `  ${measure.padEnd(19)}  ${String(total).padEnd(width)}  ${madeUp}`;
  return [
    `Worst case of one ${start} call`,
    row("workflow executions", 1, `1 ${workflow}`),
    row("at the same time", 1, `1 ${workflow}`),
    row("steps", steps, `${String(steps)} in ${workflow} (longest path)`),
    row("seconds", bounds.seconds, `${bounds.readable} · ${bounds.madeUp}`),
    row("output tokens", bounds.tokens, bounds.madeUp),
    row("nesting depth", 1, workflow),
  ];
};

const AGENT_VISIT = "12 model calls (1 × 5 min) + 20 tool calls × 30 s";

/** `agboss check`'s report of the framework's test-workflow fixture (`test-application`), as printed. */
export const TEST_APPLICATION_REPORT = `${[
  "test-application 1.0.0, profiles dev",
  "",
  ...singleWorstCase("chat-workflow-start", "test-workflow", 2, {
    seconds: 3845,
    readable: "1 h 4 min 5 s",
    tokens: 36016,
    madeUp:
      "coder-agent: 12 model calls (1 × 5 min) + 8 tool calls × 30 s; main-router: 1 model call: 1 × 5 s; researcher-agent: 12 model calls (1 × 5 min) + 8 tool calls × 30 s",
  }),
  "",
  NOT_COUNTED_LINE,
  "",
].join("\n")}\n`;

/** `agboss check`'s report of the CLI's parts fixture (`parts-application`), as printed. */
export const PARTS_APPLICATION_REPORT = `${[
  "parts-application 1.0.0, profiles dev",
  "",
  ...singleWorstCase("five-parts-workflow-start", "parts-workflow", 1, {
    seconds: 4200,
    readable: "1 h 10 min",
    tokens: 12000,
    madeUp: `five-parts-agent: ${AGENT_VISIT}`,
  }),
  "",
  ...singleWorstCase("six-parts-workflow-start", "parts-workflow", 1, {
    seconds: 4200,
    readable: "1 h 10 min",
    tokens: 12000,
    madeUp: `six-parts-agent: ${AGENT_VISIT}`,
  }),
  "",
  NOT_COUNTED_LINE,
  "",
].join("\n")}\n`;
