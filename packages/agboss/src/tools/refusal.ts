/**
 * A tool's business refusal (#1527): the tool ran and declines the call — "this file is outside the
 * workspace" — which is no failure of the tool. `execute` returns or throws `ToolRefusal.of({ reason,
 * guide? })`; the model reads the `reason` as the call's data and the `guide`, the tool's own trusted
 * advice, as a `<system-reminder>` of the loop (Wiki → Tools). Small and import-light: part of the root entry.
 */

/** What a refusal says: why the call is declined, and the tool's advice to the model, if any. */
export interface ToolRefusalOptions {
  /** Why the call is declined: the call's data, read by the model as the tool's answer. */
  readonly reason: string;
  /** What the model should do instead, written by the tool's developer: a trusted reminder. */
  readonly guide?: string;
}

/**
 * A refusal built by `ToolRefusal.of` — nominal: a plain object with a `reason` is no refusal. An
 * `Error`, so `throw ToolRefusal.of(…)` is a proper throw; its message is the reason. Never an
 * `AGBossError`: it is the tool's answer, not a failure of the framework or of the tool.
 */
export class ToolRefusal extends Error {
  declare private readonly built: true;
  /** The error's name: a refusal reads as one in a stack trace. */
  override readonly name = "ToolRefusal";

  private constructor(
    /** Why the call is declined: what the model reads as the call's answer. */
    readonly reason: string,
    /** The tool's advice to the model, read as a trusted reminder; none when it gives none. */
    readonly guide: string | undefined,
  ) {
    super(reason);
    Object.freeze(this);
  }

  /** The refusal of a call: `ToolRefusal.of({ reason: "outside the workspace", guide: "Use read-file-tool" })`. */
  static of(options: ToolRefusalOptions): ToolRefusal {
    const { reason, guide } = options;
    if (typeof reason !== "string" || reason === "")
      throw new TypeError("ToolRefusal.of: reason must be a non-empty string");
    if (guide !== undefined && (typeof guide !== "string" || guide === ""))
      throw new TypeError("ToolRefusal.of: guide, when given, must be a non-empty string");
    return new ToolRefusal(reason, guide);
  }
}

/** Whether a value is a refusal built by `ToolRefusal.of`. */
export const isToolRefusal = (value: unknown): value is ToolRefusal => value instanceof ToolRefusal;
