import type { ExperimentRecord } from "@agboss/core";
import { commandLineOf } from "./cli/command-line.js";
import { textOption, type CommandContext } from "./cli/context.js";
import { usageError } from "./cli/errors.js";

/** Option parsing and line formatting helpers shared by `agboss experiments` (#1665). */
export const COMMAND = "experiments";

export function needed(context: CommandContext, name: string): string {
  const value = textOption(context.values, name);
  if (value !== undefined && value.trim() !== "") return value;
  throw usageError(COMMAND, "usage.missing-option", `option --${name} is required`);
}

export function numberOf(
  context: CommandContext,
  name: string,
  { rule, isValid }: { readonly rule: string; readonly isValid: (value: number) => boolean },
): number | undefined {
  const given = textOption(context.values, name);
  if (given === undefined) return undefined;
  const value = Number(given);
  if (given.trim() !== "" && Number.isFinite(value) && isValid(value)) return value;
  throw usageError(COMMAND, "usage.option-value", `option --${name} needs ${rule}, got "${given}"`);
}

export function bpsOption(context: CommandContext, name: string): number | undefined {
  return numberOf(context, name, {
    rule: "a whole number of basis points from 0 to 10000, in steps of 10",
    isValid: (value) => value >= 0 && value <= 10_000 && value % 10 === 0,
  });
}

export function weightOf(context: CommandContext): number {
  needed(context, "weight-bps");
  return bpsOption(context, "weight-bps") ?? 0;
}

export const summaryOf = (record: ExperimentRecord): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== "salt" && key !== "slotMap"));

export function told(context: CommandContext, record: ExperimentRecord): void {
  const { experimentId, name, workflow, mode, status } = record;
  context.say(`${experimentId}  ${name}  ${workflow}  ${mode}  ${status}`);
  for (const { variantId, profile, buildId, weightBps, status: vStatus } of record.variants) {
    const target = profile === undefined ? `build ${buildId ?? ""}` : `profile ${profile}`;
    context.say(`  ${variantId}  ${target}  ${String(weightBps / 100)} %  ${vStatus}`);
  }
  if (status === "promoted" && record.endedAt === undefined) {
    const close = commandLineOf("experiments close", [
      ["id", experimentId],
      ["yes", true],
    ]);
    context.say(
      `  the winner is not the default in code yet: deploy it as the default, then ${close}`,
    );
  }
}
