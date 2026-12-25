import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CostReport, DryRunMocks, DryRunOptions, SimulationReport } from "@agboss/core";
import { costTotal } from "./finops.js";
import { flagOption, listOption, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";

/**
 * The flags of `agboss run --dry-run` (#1620, ADR-0046): what they ask of `app.execute(…, { dryRun })`,
 * and the refusals of their combinations — a dry-run flag without `--dry-run` is `usage.option-requires-dry-run`,
 * `--dry-run` beside `--pause` is `usage.option-conflict` (a resume is no run to simulate).
 */

/** The `--mock-*` flags and the table of `mocks` each fills. */
const MOCK_FLAGS = [
  ["mock-tool", "tools"],
  ["mock-action", "actions"],
  ["mock-a2a", "a2a"],
  ["mock-mcp", "mcp"],
] as const;

const REQUIRING_DRY_RUN = ["strict-dry-run", "auto-approve", ...MOCK_FLAGS.map(([flag]) => flag)];

/** `<name>=<json>` or `<name>=@<file>`: the mock's key and value. */
function mockOf(
  context: CommandContext,
  command: string,
  flag: string,
  given: string,
): [string, unknown] {
  const at = given.indexOf("=");
  if (at <= 0)
    throw usageError(
      command,
      "usage.option-value",
      `option --${flag} takes <name>=<json> or <name>=@<file>`,
    );
  const key = given.slice(0, at);
  const raw = given.slice(at + 1);
  let source = raw;
  if (raw.startsWith("@")) {
    const file = resolve(context.io.cwd, raw.slice(1));
    if (!existsSync(file))
      throw usageError(
        command,
        "input.file-not-found",
        `option --${flag}: the file ${raw.slice(1)} does not exist`,
      );
    source = readFileSync(file, "utf8").trim();
  }
  try {
    return [key, JSON.parse(source) as unknown];
  } catch {
    throw usageError(command, "input.not-json", `option --${flag} (${key}) is not valid JSON`);
  }
}

/** The `mocks` the `--mock-*` flags of a command give. */
export const mocksOf = (context: CommandContext, command: string): DryRunMocks =>
  Object.fromEntries(
    MOCK_FLAGS.flatMap(([name, table]) => {
      const given = listOption(context.values, name).map((one) =>
        mockOf(context, command, name, one),
      );
      return given.length === 0 ? [] : [[table, Object.fromEntries(given)] as const];
    }),
  );

/** The dry run `agboss run` asks for; `undefined` for a live run. */
export function dryRunOptionsOf(context: CommandContext): DryRunOptions | undefined {
  const { values } = context;
  if (!flagOption(values, "dry-run")) {
    const stray = REQUIRING_DRY_RUN.find(
      (name) => values[name] !== undefined && values[name] !== false,
    );
    if (stray !== undefined)
      throw usageError(
        "run",
        "usage.option-requires-dry-run",
        `option --${stray} requires --dry-run`,
      );
    return undefined;
  }
  if (textOption(values, "pause") !== undefined)
    throw usageError(
      "run",
      "usage.option-conflict",
      "--dry-run starts a simulated run and does not take --pause",
    );
  const mocks = mocksOf(context, "run");
  return {
    ...(flagOption(values, "strict-dry-run") ? { onUnstubbedWrite: "fail" as const } : {}),
    ...(flagOption(values, "auto-approve") ? { pausePolicy: "auto-approve" as const } : {}),
    ...(Object.keys(mocks).length === 0 ? {} : { mocks }),
  };
}

/** What a dry run spent: its model calls were real and count against the `@Budget`s. */
export const spendLine = (spend: CostReport): string =>
  `dry-run spend: ${costTotal(spend)} — a dry run calls the real models; the spend is metered against the budgets`;

/** The one line of a dry run's summary on stderr. */
export function simulationLine(simulation: {
  readonly summary: {
    readonly interceptedWrites: number;
    readonly synthesizedOutputs: number;
    readonly wouldPauseCount: number;
  };
}): string {
  const { interceptedWrites, synthesizedOutputs, wouldPauseCount } = simulation.summary;
  return `dry-run simulation: ${String(interceptedWrites)} write(s) intercepted · ${String(synthesizedOutputs)} synthesized · ${String(wouldPauseCount)} pause(s)`;
}

/** The `--json` result of a run with, when it was a dry run, its `simulation` — and its summary line on stderr. */
export function withSimulation(
  context: CommandContext,
  result: { readonly simulation?: SimulationReport | undefined; readonly spend: CostReport },
  output: Record<string, unknown>,
): Record<string, unknown> {
  if (result.simulation === undefined) return output;
  context.warn(simulationLine(result.simulation));
  context.warn(spendLine(result.spend));
  return { ...output, simulation: result.simulation };
}
