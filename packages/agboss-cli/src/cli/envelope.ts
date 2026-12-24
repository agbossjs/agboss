import { jsonText } from "./printable.js";
import type { CommandOutcome } from "./context.js";
import { isExplainable } from "./explainable.js";
import { EXIT_CODES, type CliError } from "./errors.js";

/** What `--json` prints on stdout — one object, the same shape for every command (#198). */
export interface Envelope {
  readonly schema: 1;
  readonly ok: boolean;
  readonly command: string;
  readonly result?: unknown;
  readonly created?: readonly string[];
  readonly modified?: readonly string[];
  readonly warnings: readonly string[];
  /** `true` when a control plane ran the change while its audit entry could not be written (#1626); absent otherwise. */
  readonly auditDegraded?: true;
  readonly error?: EnvelopeError;
}

/** What a call met on its way that its envelope says whether it ended well or not. */
export interface CallNotices {
  auditDegraded: boolean;
}

/** What a person and an agent read of a change that ran unaudited. */
export const AUDIT_DEGRADED =
  "the control plane ran this change without its audit entry: its log took none (x-agboss-audit-degraded) — see to the instance's Logger, and record who did this and why";

const noticesOf = (notices: CallNotices | undefined, warnings: readonly string[]) =>
  notices?.auditDegraded === true
    ? { warnings: [...warnings, AUDIT_DEGRADED], auditDegraded: true as const }
    : { warnings };

/**
 * The failure of a command as an agent reads it (#1494, `schema` stays 1): the code, the exit code the
 * process ends with, the message, and what to do about it — so it never regexes prose.
 */
export interface EnvelopeError {
  readonly code: string;
  readonly exitCode: number;
  readonly message: string;
  readonly hint?: string;
  readonly nextCommand?: string;
  readonly humanActionRequired?: boolean;
  /** `agboss explain <code>`, when explain knows the code. */
  readonly explainCommand?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** The envelope of a command that ran (ok unless it reported a failure itself). */
export function envelopeOf(
  command: string,
  outcome: CommandOutcome,
  notices?: CallNotices,
): Envelope {
  return {
    schema: 1,
    ok: outcome.failure === undefined,
    command,
    ...(outcome.result === undefined ? {} : { result: outcome.result }),
    ...(outcome.created === undefined ? {} : { created: outcome.created }),
    ...(outcome.modified === undefined ? {} : { modified: outcome.modified }),
    ...noticesOf(notices, outcome.warnings ?? []),
    ...(outcome.failure === undefined ? {} : { error: errorOf(outcome.failure) }),
  };
}

/** The envelope of a command that failed before or while running. */
export const failedEnvelope = (
  command: string,
  error: CliError,
  notices?: CallNotices,
): Envelope => ({
  schema: 1,
  ok: false,
  command,
  ...noticesOf(notices, []),
  error: errorOf(error),
});

const errorOf = (error: CliError): EnvelopeError => ({
  code: error.code,
  exitCode: EXIT_CODES[error.kind],
  message: oneLine(error.message),
  ...(error.advice.hint === undefined ? {} : { hint: error.advice.hint }),
  ...(error.advice.nextCommand === undefined ? {} : { nextCommand: error.advice.nextCommand }),
  ...(error.advice.humanActionRequired === true ? { humanActionRequired: true } : {}),
  ...(isExplainable(error.code) ? { explainCommand: `agboss explain ${error.code}` } : {}),
  ...(error.advice.details === undefined ? {} : { details: error.advice.details }),
});

/** Messages are one line: multi-line ones (rule lists) are joined. */
export const oneLine = (message: string): string =>
  message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");

export const envelopeText = (envelope: Envelope): string => `${jsonText(envelope, 2)}\n`;
