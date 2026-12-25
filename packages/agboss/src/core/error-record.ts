import type { Class } from "../components/injection.js";
import { errorCausesOf, safeErrorProperty, safeErrorText, walkErrors } from "./error-causes.js";
import {
  durableRecordOf,
  errorRecordFromDurable,
  type DurableErrorRecord,
} from "./error-record-durable.js";
import { AGBossError, type ErrorDetails } from "./errors.js";

/**
 * An error as the flow keeps it in its state: plain JSON, so it survives a serialising checkpointer
 * (a resumed run still routes on it). `code` is the code of the error's class; `lineage` the codes
 * of its class and every class above it (`step.action`, `step`, `agboss`); `cause` the same for the
 * error it wraps.
 */
export interface ErrorRecord {
  readonly name: string;
  readonly code: string;
  /** The codes of the error's class and its parent classes, nearest first (Error excluded). */
  readonly lineage: readonly string[];
  readonly message: string;
  readonly details?: ErrorDetails;
  readonly cause?: ErrorRecord;
}

/**
 * A class's own `static code` (#1325): never an inherited one — a user's `class CustomError extends
 * AGBossError {}` has none, so it is caught by its name and not by every `AGBossError` through the
 * `agboss` its parent's code would be.
 */
const staticCodeOf = (cls: unknown): string | undefined => {
  if (typeof cls !== "function" || !Object.hasOwn(cls, "code")) return undefined;
  const code: unknown = Reflect.get(cls, "code");
  return typeof code === "string" ? code : undefined;
};

/**
 * The code a class is caught by: its `static code` (every framework error has one; a user error
 * class may declare one), else its class name. `undefined` for `Error`: it catches everything.
 */
export function codeOfErrorClass(cls: Class): string | undefined {
  if (cls === Error) return undefined;
  return staticCodeOf(cls) ?? cls.name;
}

const codeOfConstructor = (constructor: unknown): string =>
  staticCodeOf(constructor) ?? (typeof constructor === "function" ? constructor.name : "Error");

const parentOf = (prototype: object): object | null => Reflect.getPrototypeOf(prototype);

/** The codes of an error's class and its parents up to `Error` (repeats of an inherited code once). */
function lineageOf(error: Error): readonly string[] {
  const codes: string[] = [];
  for (
    let prototype = parentOf(error);
    prototype !== null && prototype !== Error.prototype && prototype !== Object.prototype;
    prototype = parentOf(prototype)
  ) {
    const code = codeOfConstructor(Reflect.get(prototype, "constructor"));
    if (codes.at(-1) !== code) codes.push(code);
  }
  return codes.length === 0 ? ["Error"] : codes;
}

const detailsOf = (error: Error): ErrorDetails | undefined => {
  try {
    const details = safeErrorProperty(error, "details");
    return typeof details === "object" && details !== null
      ? Object.fromEntries(Object.entries(details))
      : undefined;
  } catch {
    return undefined;
  }
};

const safeStringField = (error: Error, key: "name" | "message", fallback: string): string => {
  const value = safeErrorProperty(error, key);
  return typeof value === "string" ? value : fallback;
};

/**
 * How deep a record's cause chain goes (#598): the same depth wherever a record is made — on the
 * instance that saw the error and from a durable record on another — so both route it alike.
 */
export const MAX_ERROR_CAUSES = 32;

/** The code of a recorded error that was no framework error: nothing of the original's leaves with it. */
export const INTERNAL_CODE = "internal";

/**
 * A failure rebuilt from its durable record on another instance or after a takeover (#598): a
 * child's claimed failure, an undo's mark, a remote child's queue row. Its record is the original's
 * (its class line by code, its causes; no details), so `.onError` routes it as the original was
 * routed — the same side path on every holder. `instanceof` the original's class does not hold.
 */
export class RecordedError extends AGBossError {
  readonly record: ErrorRecord;
  /**
   * Whether the original was a framework error (`AGBossError`'s line). Only then is its code a framework
   * code, safe to show at a boundary; any other original — a third-party SDK's error, a project's own —
   * is `internal` here, whatever code its record holds.
   */
  readonly isFramework: boolean;

  /**
   * An `AGBossError` itself (#1325), so `Result.try`, the families' handlers and the reports treat a
   * failure rebuilt from a record as they treat the original; its `code` is the original's own.
   */
  constructor(record: ErrorRecord) {
    const cause = buildingInnerCause ? undefined : recordedCauseOf(record);
    super(record.message, { cause });
    this.name = record.name;
    this.record = record;
    this.isFramework = record.lineage.includes(AGBossError.code);
    Object.defineProperty(this, "code", {
      value: this.isFramework ? record.code : INTERNAL_CODE,
      enumerable: true,
    });
  }
}

let buildingInnerCause = false;

/** Builds the inner `RecordedError` chain iteratively, stopping on cycles or past `MAX_ERROR_CAUSES`. */
function recordedCauseOf(record: ErrorRecord): RecordedError | undefined {
  const walk = walkErrors(record, { anyObject: true, limit: MAX_ERROR_CAUSES + 1 });
  const chain = walk.entries as ErrorRecord[];
  if (chain.length <= 1) return undefined;
  let built: RecordedError | undefined;
  buildingInnerCause = true;
  try {
    for (let index = chain.length - 1; index >= 1; index -= 1) {
      const entry = chain[index];
      if (entry === undefined) continue;
      const node = new RecordedError(entry);
      if (built !== undefined)
        Object.defineProperty(node, "cause", { value: built, writable: true, configurable: true });
      built = node;
    }
  } finally {
    buildingInnerCause = false;
  }
  return built;
}

const withoutCause = (record: ErrorRecord): Omit<ErrorRecord, "cause"> => {
  const copy: { cause?: ErrorRecord } & Omit<ErrorRecord, "cause"> = { ...record };
  delete copy.cause;
  return copy;
};

/** A record cut to `depth` causes below it. */
function cutTo(record: ErrorRecord, depth: number): ErrorRecord {
  const chain = [
    ...errorCausesOf(record, { anyObject: true, limit: Math.max(0, depth) + 1 }),
  ] as ErrorRecord[];
  return (
    chain.reduceRight<ErrorRecord | undefined>((cause, current) => {
      const rest = withoutCause(current);
      return cause === undefined ? rest : { ...rest, cause };
    }, undefined) ?? withoutCause(record)
  );
}

const nonErrorRecordOf = (thrown: unknown): ErrorRecord => ({
  name: "Error",
  code: "Error",
  lineage: ["Error"],
  message: safeErrorText(thrown),
});

function singleRecordOf(thrown: unknown, cause: ErrorRecord | undefined): ErrorRecord {
  if (!(thrown instanceof Error)) return nonErrorRecordOf(thrown);
  const details = detailsOf(thrown);
  const lineage = lineageOf(thrown);
  return {
    name: safeStringField(thrown, "name", "Error"),
    code: lineage[0] ?? "Error",
    lineage,
    message: safeStringField(thrown, "message", ""),
    ...(details === undefined ? {} : { details }),
    ...(cause === undefined ? {} : { cause }),
  };
}

/**
 * The record of a thrown value, its causes included (a non-`Error` reads as a plain `Error`; a
 * chain that loops ends at its first repeat, one past `MAX_ERROR_CAUSES` is cut there); a
 * `RecordedError`'s is the record it was rebuilt from.
 */
export function errorRecordOf(thrown: unknown): ErrorRecord {
  const walk = walkErrors(thrown, {
    limit: MAX_ERROR_CAUSES + 1,
    includeNonErrors: true,
    stopAt: (entry) => entry instanceof RecordedError,
  });
  const { entries } = walk;
  let record: ErrorRecord | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    record =
      entry instanceof RecordedError
        ? cutTo(entry.record, MAX_ERROR_CAUSES - index)
        : singleRecordOf(entry, record);
  }
  return record ?? nonErrorRecordOf(thrown);
}

/** How closely a handler's code matches a record: its distance in the class line and cause depth. */
export interface ErrorMatch {
  /** 0 = the error's own class, 1 = its parent, … */
  readonly distance: number;
  /** 0 = the error itself, 1 = its cause, … */
  readonly depth: number;
}

/** Where `code` matches the record or one of its causes, the closest class first; none = no match. */
export function errorMatchOf(
  record: ErrorRecord,
  code: string | undefined,
  startDepth = 0,
): ErrorMatch | undefined {
  let best: ErrorMatch | undefined;
  let depth = startDepth;
  for (const entry of errorCausesOf(record, { anyObject: true, limit: MAX_ERROR_CAUSES + 1 })) {
    const current = entry as ErrorRecord;
    const own = code === undefined ? -1 : current.lineage.indexOf(code);
    if (own >= 0 && (best === undefined || own < best.distance)) best = { distance: own, depth };
    depth += 1;
  }
  return best;
}

/** Whether a record (or one of its causes) is of the code, or of a class under it. */
export function recordMatches(record: ErrorRecord, code: string | undefined): boolean {
  return code === undefined || errorMatchOf(record, code) !== undefined;
}

/**
 * An error as a durable store keeps it (#598): its record — name, code, class line, message and
 * causes, the `details` left out — as JSON, written where a failure crosses a takeover or an
 * instance (a child's claimed failure, an undo's mark, a remote child's queue row) and rebuilt there
 * as a `RecordedError`, whose record routes it as the original was routed. A value that is no such
 * record (written before #598, or broken) is `undefined`: the caller's older rule applies, the same
 * on every instance.
 */

export {
  durableRecordOf,
  errorRecordFromDurable,
  type DurableErrorRecord,
  type DurableJson,
} from "./error-record-durable.js";

/** The durable form of a thrown value's record (`errorRecordOf`). */
export const durableErrorOf = (thrown: unknown): DurableErrorRecord =>
  durableRecordOf(errorRecordOf(thrown));

/** The failure a store's value holds, rebuilt; `undefined` when it holds no record. */
export function recordedErrorOf(value: unknown): RecordedError | undefined {
  const record = errorRecordFromDurable(value);
  return record === undefined ? undefined : new RecordedError(record);
}
