/**
 * A value the caller's own invariant promises is there (#1623): the fuzzers and the crash-recovery
 * helper read the graphs and records they built themselves, where an absent value is a bug of theirs.
 */
export function defined<TValue>(value: TValue | undefined): TValue {
  if (value === undefined)
    throw new TypeError("a value the test tool's own invariant promises is missing");
  return value;
}
