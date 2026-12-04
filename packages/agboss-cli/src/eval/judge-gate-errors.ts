import { CliError } from "../cli/errors.js";

/** Fixtures nobody approved: the state of the approvals is the project gate's layer (decision 96) — exit 7, under the check's own code. */
export const unapprovedFixturesError = (
  problems: readonly { readonly message: string }[],
): CliError =>
  new CliError(
    "gate",
    "judge.unapproved-fixtures",
    `[judge.unapproved-fixtures] ${problems.map((one) => one.message).join("; ")}`,
  );
