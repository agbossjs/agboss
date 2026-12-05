import type { EvalCase } from "./cases.js";

/**
 * The error code a case expects its last turn to fail with (#886): `expectedError` as written, a code or
 * the error class that carries one; undefined when the case expects no error.
 */
export function expectedErrorCodeOf(written: Pick<EvalCase, "expectedError">): string | undefined {
  const { expectedError } = written;
  // an error class is a function with a static `code`
  return typeof expectedError === "string" ? expectedError : expectedError?.code;
}
