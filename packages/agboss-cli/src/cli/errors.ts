import { ConfigError, keyTextRuleOf } from "@agboss/core";
import { EvalStoreError, leftByChange, ProfileError } from "@agboss/core/internal";
import { StoreError, StoreErrorKind } from "@agboss/core/stores";
import { ScaffoldConflictError, ScaffoldError, ScaffoldUsageError } from "../scaffold/errors.js";
import { NoTextStartError } from "./text-start.js";

/** What went wrong, as an agent tells it apart: by the exit code (#198). */
export type CliErrorKind =
  | "internal"
  | "usage"
  | "language"
  | "conflict"
  | "quality"
  | "compatibility"
  | "gate"
  | "eval-blocked"
  | "outcome-unknown"
  | "unverified";

/**
 * The one exit-code table of the CLI (#1464, #1480): CI tells from the code alone which layer failed.
 * 0 ok · 1 internal · 2 usage · 3 language (`agboss check`: the source breaks a rule) · 4 conflict
 * (a scaffold would overwrite a file) · 5 quality (#396: an eval case regressed against its
 * baseline — the agent got worse, the project still loads) · 6 compatibility (`agboss check
 * --against`) · 7 project gate (`agboss gate check` / `gate run`) · 8 eval blocked (a judge, a
 * budget, a holdout or a simulator stopped the eval before it could say) · 9 outcome unknown (#1626: a change sent to
 * a remote control plane whose answer was lost — it may have run: read the state before asking again) · 10 unverified
 * (`agboss deploy check`: no rule is broken, but something a rule needs could not be established — not a pass).
 */
export const EXIT_CODES: Readonly<Record<CliErrorKind, number>> = {
  internal: 1,
  usage: 2,
  language: 3,
  conflict: 4,
  quality: 5,
  compatibility: 6,
  gate: 7,
  "eval-blocked": 8,
  "outcome-unknown": 9,
  unverified: 10,
};

/**
 * What an agent can do about a failure without reading prose (#1494): the fields of `Envelope.error` beyond
 * the code, the exit code and the message. Never a model's or a stored text.
 */
export interface CliAdvice {
  /** One sentence: what to do. */
  readonly hint?: string;
  /** The exact command that fixes or continues it. */
  readonly nextCommand?: string;
  /** A person must act (touch a hardware key, confirm): an agent hands the `nextCommand` over and stops. */
  readonly humanActionRequired?: boolean;
  /** Structured facts, e.g. the closest names. */
  readonly details?: Readonly<Record<string, unknown>>;
}

/** A failure the CLI reports in one line (and in the JSON envelope as `error: { code, exitCode, message, … }`). */
export class CliError extends Error {
  override name = "CliError";
  constructor(
    readonly kind: CliErrorKind,
    /** A stable code, e.g. `usage.unknown-option`, `workflow.not-found`. */
    readonly code: string,
    message: string,
    readonly advice: CliAdvice = {},
  ) {
    super(message);
  }
}

/** Unknown flag, missing value or required option: names it and points to the command's help. */
export const usageError = (
  command: string,
  code: string,
  message: string,
  advice: CliAdvice = {},
): CliError => new CliError("usage", code, `${message} — see agboss help ${command}`, advice);

/**
 * A `--scope <id>` as given, once it is a key's text: else a usage error naming the rule, never the
 * id — a scope id no source can have would read nothing, silently.
 */
export function scopeOptionOf(command: string, scope: string | undefined): string | undefined {
  const rule = scope === undefined ? undefined : keyTextRuleOf(scope);
  if (rule === undefined) return scope;
  throw usageError(
    command,
    "usage.option-value",
    `option --scope needs a scope id, and a scope id is a key's text: this one breaks ${rule}`,
  );
}

/**
 * A `--tenant <id>` as given, once it is a key's text (#580, the rules of #552): else a usage error
 * naming the rule, never the id — a tenant id no tenant can have would read nothing, silently.
 */
export function tenantOptionOf(command: string, tenant: string | undefined): string | undefined {
  const rule = tenant === undefined ? undefined : keyTextRuleOf(tenant);
  if (rule === undefined) return tenant;
  throw usageError(
    command,
    "usage.option-value",
    `option --tenant needs a tenant id, and a tenant id is a key's text: this one breaks ${rule}`,
  );
}

/** Errors of an invalid project: the application, its workflows or their parts, fixed by editing the project. */
const PROJECT_ERRORS: readonly (readonly [new (...args: never[]) => Error, string])[] = [
  [ConfigError.ApplicationLoad, "application.load"],
  [ConfigError.WorkflowLoad, "workflow.load"],
  [ConfigError.GraphRules, "graph.rules"],
  [ConfigError.Component, "workflow.assembly"],
  [ConfigError.Prompt, "workflow.assembly"],
  [ConfigError.NoDefaultRouter, "workflow.assembly"],
  [ConfigError.ModelSettings, "model.configuration"],
  [ProfileError, "profile.invalid"],
  [NoTextStartError, "workflow.no-text-start"],
  [ConfigError.EvalCase, "eval.case-invalid"],
  [EvalStoreError, "eval.store-not-isolated"],
];

function scaffoldError(error: ScaffoldError): CliError {
  if (error instanceof ScaffoldConflictError)
    return new CliError("conflict", "scaffold.conflict", error.message);
  if (error instanceof ScaffoldUsageError)
    return new CliError("usage", "scaffold.usage", error.message);
  return new CliError("language", "scaffold.project", error.message);
}

/** The refusals of a database whose schema is not this build's (exit 6), and the command that says what it is at. */
const SCHEMA_ERRORS: Readonly<Partial<Record<StoreErrorKind, string>>> = {
  [StoreErrorKind.SchemaMissing]: "db.schema-missing",
  [StoreErrorKind.SchemaTooNew]: "db.schema-too-new",
};
const NEXT = { nextCommand: "agboss db status --json" };

/** What is said of an error that came once the change the command asked for had begun (#1843): it refuses nothing. */
const lateErrorOf = ({ kind, code, message, advice }: CliError): CliError =>
  new CliError(kind, code, `${message} — the change you asked for may have been made`, {
    ...advice,
    hint: "read the state before you ask again: agboss threads history <threadId>, agboss pauses list, agboss schedules list",
  });

/** Any thrown value → a CliError with its kind; anything unrecognised is internal (exit 1). */
export function cliErrorOf(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const told = toldOf(error);
  return leftByChange(error) ? lateErrorOf(told) : told;
}

function toldOf(error: unknown): CliError {
  if (error instanceof ScaffoldError) return scaffoldError(error);
  if (error instanceof ConfigError.Environment)
    return new CliError("language", error.code, error.message);
  if (error instanceof StoreError) {
    if (error.kind === StoreErrorKind.DeploymentUnsupported)
      return new CliError("compatibility", "db.deployment-unsupported", error.message);
    const schema = SCHEMA_ERRORS[error.kind];
    if (schema !== undefined) return new CliError("compatibility", schema, error.message, NEXT);
  }
  const message = error instanceof Error ? error.message : String(error);
  const known = PROJECT_ERRORS.find(([type]) => error instanceof type);
  if (known !== undefined) return new CliError("language", known[1], message);
  return new CliError("internal", "internal", message);
}
