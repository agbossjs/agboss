import { flagOption, textOption, type OptionValues } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { CHAOS_VARIABLE, FUZZ_VARIABLE, SEED_VARIABLE } from "./summaries.js";

/** The options of `agboss test` (#1625), checked, and the environment they make for the tests. */

export interface TestOptions {
  readonly vcr: string | undefined;
  readonly node: string | undefined;
  readonly seed: number | undefined;
  readonly fuzz: boolean;
  readonly chaos: boolean;
  /** `--timeout`, in milliseconds. */
  readonly timeout: number | undefined;
  /** `--profile`: what the direct proofs run on, instead of `test`. */
  readonly profile: string | undefined;
}

/** The milliseconds of `--<option>`; a usage error for anything but a positive whole number. */
export function millisecondsOf(command: string, option: string, text: string): number {
  const ms = Number(text);
  if (!Number.isInteger(ms) || ms <= 0)
    throw usageError(
      command,
      "usage.option-value",
      `option --${option} needs a positive number of milliseconds, got ${text}`,
    );
  return ms;
}

function timeoutOf(text: string | undefined): number | undefined {
  return text === undefined ? undefined : millisecondsOf("test", "timeout", text);
}

/** The `--seed`: a whole number from 0 (the fuzzers' own rule), else a usage error. */
function seedOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const seed = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(seed) || seed < 0)
    throw usageError(
      "test",
      "usage.option-value",
      `option --seed needs a whole number from 0, got ${text}`,
    );
  return seed;
}

/** The `--profile` of the proofs: a usage error where there is none to run, since a test chooses its own. */
function profileOf(values: OptionValues): string | undefined {
  const profile = textOption(values, "profile");
  if (profile === undefined || flagOption(values, "fuzz") || flagOption(values, "chaos"))
    return profile;
  throw usageError(
    "test",
    "usage.option-value",
    "option --profile is for the proofs of --fuzz and --chaos: a test chooses its own (testWith(App, { profile }))",
  );
}

export const testOptionsOf = (values: OptionValues): TestOptions => ({
  vcr: textOption(values, "vcr"),
  node: textOption(values, "vcr-node"),
  seed: seedOf(textOption(values, "seed")),
  fuzz: flagOption(values, "fuzz"),
  chaos: flagOption(values, "chaos"),
  timeout: timeoutOf(textOption(values, "timeout")),
  profile: profileOf(values),
});

/** The environment of the runner: the caller's, with what the options set. */
export function testEnvOf(
  env: NodeJS.ProcessEnv,
  { vcr, node, seed, fuzz, chaos }: TestOptions,
): NodeJS.ProcessEnv {
  const made: NodeJS.ProcessEnv = {
    ...env,
    ...(vcr === undefined ? {} : { AGBOSS_VCR_MODE: vcr }),
    ...(node === undefined ? {} : { AGBOSS_VCR_TARGETS: node }),
    ...(fuzz ? { [FUZZ_VARIABLE]: "1" } : {}),
    ...(seed === undefined ? {} : { [SEED_VARIABLE]: String(seed) }),
    ...(chaos ? { [CHAOS_VARIABLE]: "1" } : {}),
  };
  // replay answers every call from the cassettes: no component is recorded anew, whatever the environment says
  if (vcr === "replay") delete made.AGBOSS_VCR_TARGETS;
  return made;
}
