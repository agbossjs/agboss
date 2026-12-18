import type { CliCode } from "./cli-codes.js";

/**
 * The code of the log check of `agboss check` (#1610): a warning of the language layer, exit 0, an error
 * (exit 7) where `gates.yaml` says `language: { warnings: error }`.
 */
export const LOG_CODES: readonly CliCode[] = [
  {
    code: "log.raw-console",
    kind: "language",
    means:
      "a component writes to the global console, bypassing @PiiPolicy masking and the trace correlation of its step (a warning of agboss check; an error under gates.yaml language: { warnings: error })",
    fix: "inject StepLogger (deps: [StepLogger]) and call info / warn / error, or mark the class @AllowAmbientEffects({ reason }) when the console is meant",
  },
];
