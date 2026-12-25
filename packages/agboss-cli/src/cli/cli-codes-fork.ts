import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [code: string, means: string, fix?: string])[],
): readonly CliCode[] =>
  rows.map(([code, means, fix]) => ({ code, kind, means, ...(fix === undefined ? {} : { fix }) }));

/** The failures of `agboss executions fork` (#1621). */
export const FORK_CODES: readonly CliCode[] = [
  ...of("usage", [
    [
      "fork.unacknowledged-effects",
      "--live-effects without exactly the effects the fork can reach in --ack-effects: the message lists them, and what the source did that could be done again",
      "leave --live-effects out for a dry run, or add --ack-effects with the ids of the message once this is what is meant",
    ],
    [
      "fork.prompt-invalid",
      "a --prompt or --prompt-file breaks a rule of the prompts (input in instructions, an unknown variable)",
      "write it as the prompt of an agent in the code: the input comes in by itself",
    ],
    [
      "fork.simulation-refused",
      "the dry run ended: a mock that is no answer of its component, or a call nothing answers under --freeze-boundaries or --strict-dry-run",
      "correct or add the --mock-* flag the message names",
    ],
  ]),
];
