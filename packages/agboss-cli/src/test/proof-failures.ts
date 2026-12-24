import { cliErrorOf, type CliError } from "../cli/errors.js";
import { refusalIn, type SealedError } from "./sealed-error.js";
import type { TestFailure } from "./vitest-json.js";

/**
 * How a proof with no test tells what went wrong (#1625). What the seal refused is named first and as what it is: an error
 * or a violation it led to is no fault of the project.
 */

/** The attempts recorded so far and the one that ended the run, each once, taken out of the record. */
function takenFrom(attempts: SealedError[], thrown: unknown): readonly SealedError[] {
  const last = refusalIn(thrown);
  const taken = [...attempts.splice(0), ...(last === undefined ? [] : [last])];
  return taken.filter(
    (one, at) => taken.findIndex((other) => other.attempt === one.attempt) === at,
  );
}

/** Why there are no proofs, as the command reports it: the attempts to reach out come before the error they led to. */
export function refusalOf(
  thrown: unknown,
  attempts: SealedError[],
): Pick<CliError, "kind" | "code" | "message" | "advice"> {
  const { kind, code, message, advice } = cliErrorOf(thrown);
  const reached = takenFrom(attempts, thrown).map((refusal) => refusal.message);
  if (reached.length === 0) return { kind, code, message, advice };
  const isLedTo = refusalIn(thrown) === undefined && !reached.some((one) => message.includes(one));
  return {
    kind: "gate",
    code: "proof.sealed",
    message: [...reached, ...(isLedTo ? [message] : [])].join("; "),
    advice: {
      hint: "do it in onStart or on the first call, not while the module loads; or write a test of the workflow",
    },
  };
}

/** What the project's error lacks in a proof with no test, by its code. */
const ADVICE: Readonly<Record<string, string>> = {
  // the shell's variables never reach a proof
  "config.environment":
    "a proof with no test does not see the shell's variables: set this one with configureEnv in the project's test profile",
  // the toolkit's message names an option of `testWith`
  "test.live-call-blocked":
    "a proof with no test has no testWith to allow it in: write a test of the workflow",
};

function failureOf(file: string, test: string, error: unknown): TestFailure {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code !== "string") return { file, test, message };
  const advice = ADVICE[code];
  return { file, test, message: advice === undefined ? message : `${message} — ${advice}`, code };
}

/** What failed in one run, named as a test would be: what it tried to reach, then an error of the project's own. */
export function failuresOf(
  { file, name }: { readonly file: string; readonly name: string },
  flag: string,
  attempts: SealedError[],
  ended?: { readonly error: unknown },
): readonly TestFailure[] {
  const refused = takenFrom(attempts, ended?.error);
  const own = ended === undefined || refusalIn(ended.error) !== undefined ? [] : [ended.error];
  return [...refused, ...own].map((error) => failureOf(file, `${name} --${flag}`, error));
}
