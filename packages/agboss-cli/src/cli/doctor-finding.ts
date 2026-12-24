/** What a check of `agboss doctor` (#1624) says. */
export type Level = "ok" | "info" | "warn" | "fail";

/** One finding of the report: what was checked, how it went, and what to do. */
export interface Finding {
  readonly check: string;
  readonly level: Level;
  readonly message: string;
  readonly code?: string;
  readonly fix?: string;
}

export const found = (
  check: string,
  level: Level,
  message: string,
  rest: Partial<Finding> = {},
): Finding => ({
  check,
  level,
  message,
  ...rest,
});
