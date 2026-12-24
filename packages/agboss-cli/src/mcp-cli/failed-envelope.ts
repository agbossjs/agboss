import type { Envelope } from "../cli/envelope.js";

/** The envelope for a call whose command wrote none: it did not run, or said nothing. */
export const failure = (command: string, code: string, message: string): Envelope => ({
  schema: 1,
  ok: false,
  command,
  warnings: [],
  error: { code, exitCode: 1, message },
});
