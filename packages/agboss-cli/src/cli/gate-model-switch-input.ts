import { existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import {
  shadowInvalid,
  shadowReportOfText,
  type GateShadowReport,
  type ShadowLines,
} from "../eval/model-switch-gate.js";
import { gitListOf } from "../eval/policy-git.js";
import { textOption, type CommandContext } from "./context.js";
import { CliError, usageError } from "./errors.js";
import type { Trigger } from "./gates-policy.js";
import { packageDirOf } from "./project-env.js";

/**
 * What `gate run model-switch` reads from its command line before anything runs (#726): the two profiles it compares,
 * and the candidate's shadow-replay report — the report checked for being evidence of this candidate at all.
 */

/** The trigger this stage belongs to. */
export const MODEL_SWITCH = "model-switch" satisfies Trigger;

/** The base and the candidate profile. */
export interface SwitchProfiles {
  readonly base: string;
  readonly candidate: string;
}

const PROFILE_OPTIONS = ["base-profile", "candidate-profile", "shadow-report"] as const;

/**
 * The profiles of `gate run model-switch`, read before anything is loaded: both required, distinct — and refused on any
 * other trigger, which compares nothing.
 */
export function switchProfilesOf(
  context: CommandContext,
  trigger: Trigger,
): SwitchProfiles | undefined {
  const command = `gate ${context.positionals[0] ?? "run"}`;
  if (trigger !== MODEL_SWITCH) {
    const given = PROFILE_OPTIONS.find((name) => textOption(context.values, name) !== undefined);
    if (given !== undefined)
      throw usageError(
        command,
        "usage.option-value",
        `option --${given} belongs to the model-switch gate, not ${trigger}`,
      );
    return undefined;
  }
  const base = textOption(context.values, "base-profile");
  const candidate = textOption(context.values, "candidate-profile");
  if (base === undefined || candidate === undefined)
    throw usageError(
      command,
      "usage.missing-option",
      "the model-switch gate compares two profiles: --base-profile <A> --candidate-profile <B>",
    );
  if (base === candidate)
    throw usageError(
      command,
      "usage.option-value",
      `--base-profile and --candidate-profile both name "${base}": a switch compares two profiles`,
    );
  return { base, candidate };
}

/** The candidate's shadow report, checked: missing where `shadow:` asks for one, or committed, is no evidence. */
export function shadowOf(
  context: CommandContext,
  lines: ShadowLines,
  candidate: string,
): GateShadowReport {
  const given = textOption(context.values, "shadow-report");
  if (given === undefined)
    throw new CliError(
      "gate",
      "gate.shadow-report-missing",
      "gates.model-switch.shadow needs the candidate's report: --shadow-report <file> of agboss eval shadow-replay --profile <candidate> --report <file>",
    );
  const file = resolve(context.io.cwd, given);
  if (!existsSync(file)) throw shadowInvalid(`${given} is not there`);
  const root = packageDirOf(context.io.cwd) ?? resolve(context.io.cwd);
  if (gitListOf(root)?.tracked.has(relative(root, file).split(sep).join("/")) === true)
    throw shadowInvalid(
      `${given} is committed to the repository: the gate reads a report its own pipeline made, never one a change carries`,
    );
  return shadowReportOfText(String(readFileSync(file)), given, candidate, lines);
}
