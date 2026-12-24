import { AGBossError, keyTextRuleOf, type PauseActor, type TenantValues } from "@agboss/core";
import { leftByChange } from "@agboss/core/internal";
import { textOption, type CommandContext } from "./context.js";
import { CliError, usageError } from "./errors.js";

/**
 * #998 PR 2 AC2: `--tenant <id|json>`, `--execution <json>`, `--owner <ownerId>` and
 * `--answered-by <actor>` for `agboss run` and `agboss chat`, plus mapping runtime caller refusals
 * of `app.execute` / `app.resume` to deterministic CLI failure codes (never echoing invalid key
 * text such as control characters or lone surrogates).
 */

export interface RunExecutionContextOptions {
  readonly tenant?: TenantValues;
  readonly tenantId?: string;
  readonly execution?: Readonly<Record<string, unknown>>;
  readonly ownerId?: string;
}

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks `value` is a key's text, naming only the broken rule — never `value`. */
export function checkedKeyOption(command: string, flagName: string, value: string): string {
  const rule = keyTextRuleOf(value);
  if (rule === undefined) return value;
  throw usageError(
    command,
    "usage.option-value",
    `option --${flagName} must be a key's text: breaks ${rule}`,
  );
}

function parseJsonObject(
  command: string,
  flagName: string,
  raw: string,
): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usageError(command, "usage.option-value", `option --${flagName} is not valid JSON`);
  }
  if (!isPlainObject(parsed)) {
    throw usageError(command, "usage.option-value", `option --${flagName} must be a JSON object`);
  }
  return parsed;
}

/** `--tenant <id|json>`: either a plain tenant id or a JSON object of `TenantContext` fields. */
export function tenantFromOption(
  command: string,
  given: string | undefined,
): { readonly tenant?: TenantValues; readonly tenantId?: string } {
  if (given === undefined) return {};
  const trimmed = given.trimStart();
  if (trimmed.startsWith("[")) {
    throw usageError(
      command,
      "usage.option-value",
      "option --tenant takes a tenant id or a JSON object, not an array",
    );
  }
  if (!trimmed.startsWith("{")) {
    const tenantId = checkedKeyOption(command, "tenant", given);
    return { tenant: { tenantId }, tenantId };
  }
  const parsed = parseJsonObject(command, "tenant", given);
  const rawTenantId = parsed.tenantId;
  if (rawTenantId !== undefined) {
    if (typeof rawTenantId !== "string") {
      throw usageError(
        command,
        "usage.option-value",
        "option --tenant field tenantId must be a string",
      );
    }
    checkedKeyOption(command, "tenant", rawTenantId);
    return { tenant: parsed, tenantId: rawTenantId };
  }
  return { tenant: parsed };
}

/** `--execution <json>`: a JSON object of declared `ExecutionContext` fields. */
export function executionFromOption(
  command: string,
  given: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (given === undefined) return undefined;
  return parseJsonObject(command, "execution", given);
}

const ACTOR_KEYS: ReadonlySet<string> = new Set(["id", "orgId"]);

/** `--answered-by <actor>`: an actor id string or `{"id":"…","orgId":"…"}` JSON for channel pauses. */
export function actorFromOption(
  command: string,
  given: string | undefined,
): PauseActor | undefined {
  if (given === undefined) return undefined;
  const trimmed = given.trimStart();
  if (trimmed.startsWith("[")) {
    throw usageError(
      command,
      "usage.option-value",
      'option --answered-by takes an actor id or {"id":"…","orgId":"…"} JSON',
    );
  }
  if (!trimmed.startsWith("{")) {
    return { id: checkedKeyOption(command, "answered-by", given) };
  }
  const parsed = parseJsonObject(command, "answered-by", given);
  const unknown = Object.keys(parsed).filter((key) => !ACTOR_KEYS.has(key));
  if (unknown.length > 0) {
    throw usageError(
      command,
      "usage.option-value",
      `option --answered-by allows only id and orgId (unknown: ${unknown.join(", ")})`,
    );
  }
  if (typeof parsed.id !== "string") {
    throw usageError(command, "usage.option-value", "option --answered-by requires a string id");
  }
  const id = checkedKeyOption(command, "answered-by", parsed.id);
  if (parsed.orgId === undefined) return { id };
  if (typeof parsed.orgId !== "string") {
    throw usageError(
      command,
      "usage.option-value",
      "option --answered-by field orgId must be a string",
    );
  }
  return { id, orgId: checkedKeyOption(command, "answered-by", parsed.orgId) };
}

/** Reads `--tenant`, `--execution` and `--owner` for `agboss run` and `agboss chat`. */
export function runContextOf(context: CommandContext): RunExecutionContextOptions {
  const { command, values } = context;
  const { tenant, tenantId } = tenantFromOption(command, textOption(values, "tenant"));
  const execution = executionFromOption(command, textOption(values, "execution"));
  const rawOwner = textOption(values, "owner");
  const ownerId = rawOwner === undefined ? undefined : checkedKeyOption(command, "owner", rawOwner);
  return {
    ...(tenant === undefined ? {} : { tenant }),
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(execution === undefined ? {} : { execution }),
    ...(ownerId === undefined ? {} : { ownerId }),
  };
}

type RunRefusal = (message: string, isPauseResume: boolean) => CliError;

const permissionDenied: RunRefusal = (message) =>
  usageError("run", "run.pause-permission-denied", message, {
    hint: "pass matching --owner <ownerId> for an owned thread, or --answered-by <actor> for a channel pause",
  });
const pauseClosed: RunRefusal = (message) => new CliError("conflict", "run.pause-closed", message);
const uninterpretable: RunRefusal = (message) =>
  usageError("run", "run.reply-uninterpretable", message, {
    hint: "pass a typed JSON answer with --decision '<json>', or a reply matching the target's @ChannelInterpreter",
  });

const RUN_REFUSALS: ReadonlyMap<unknown, RunRefusal> = new Map<unknown, RunRefusal>([
  [
    "validation.tenant-required",
    (message) =>
      usageError(
        "run",
        "run.tenant-required",
        `${message} (pass --tenant <id> or --tenant '<json>')`,
        { hint: "pass --tenant <id> or --tenant '<json>' for this multi-tenant application" },
      ),
  ],
  [
    "validation.dto-invalid",
    (message, isPauseResume) =>
      usageError("run", isPauseResume ? "run.decision-invalid" : "run.context-invalid", message),
  ],
  ["execution.invalid-thread-id", (message) => usageError("run", "usage.option-value", message)],
  ["execution.thread-owner-mismatch", permissionDenied],
  ["pause.permission-denied", permissionDenied],
  ["pause.wrong-respondent", permissionDenied],
  [
    "pause.unknown-pause",
    (message) =>
      usageError("run", "run.pause-unknown", message, {
        hint: "check the pauseId and --tenant (and omit --ephemeral when resuming across invocations)",
      }),
  ],
  ["pause.not-paused", pauseClosed],
  ["pause.closed", pauseClosed],
  ["pause.channel-interpreter-missing", uninterpretable],
  ["pause.uninterpretable-reply", uninterpretable],
]);

/** Maps caller-level runtime refusals of `app.execute` / `app.resume` to deterministic CLI codes. */
export function mapRunError(error: unknown, isPauseResume: boolean): unknown {
  // a step that a recorded answer woke threw it: it refuses no answer
  if (!(error instanceof AGBossError) || leftByChange(error)) return error;
  const code: unknown = Reflect.get(error.constructor, "code");
  const refusal = RUN_REFUSALS.get(code);
  return refusal === undefined ? error : refusal(error.message, isPauseResume);
}

/** `.catch(runFailed)`: a run's error as the CLI tells it. */
export const runFailed = (error: unknown): never => {
  throw mapRunError(error, false);
};
