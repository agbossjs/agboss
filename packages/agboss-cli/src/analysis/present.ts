/**
 * A value the code before the call guarantees, where the type system cannot see it: the declaration of an alias, the source file of
 * a path of the project. A missing one is a defect of this package, never an input's: it stops the analysis here, with its words,
 * and not as a `TypeError` far from the cause. Said without a condition at the place of use, so no place of use has a branch that
 * no test can reach.
 */
export function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("a value the analysis relies on is missing");
  return value;
}
