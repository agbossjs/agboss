import type { CommandContext, CommandHandler, CommandOutcome } from "../cli/context.js";

/** The subcommands loaded on use: each its module's handler (the others of `agboss eval` are below). */
const LOADED: Readonly<Record<string, (context: CommandContext) => Promise<CommandOutcome>>> = {
  run: async (context) => (await import("./run-cli.js")).evalRunCommand(context),
  seed: async (context) => (await import("./seed-cli.js")).evalSeedCommand(context),
  variants: async (context) => (await import("./variants-cli.js")).evalVariantsCommand(context),
  "seed-judge": async (context) =>
    (await import("./seed-judge-cli.js")).evalSeedJudgeCommand(context),
  "extract-cases": async (context) =>
    (await import("./extract-cases-cli.js")).evalExtractCasesCommand(context),
  "migrate-cases": async (context) =>
    (await import("./migrate-cases-cli.js")).evalMigrateCasesCommand(context),
  review: async (context) => (await import("./review-cli.js")).evalReviewCommand(context),
  approve: async (context) => (await import("./approve-cli.js")).evalApproveCommand(context),
  deprecate: async (context) => (await import("./deprecate-cli.js")).evalDeprecateCommand(context),
  plan: async (context) => (await import("./plan-cli.js")).evalPlanCommand(context),
  status: async (context) => (await import("./status-cli.js")).evalStatusCommand(context),
  coverage: async (context) => (await import("./coverage-cli.js")).evalCoverageCommand(context),
  "prune-cache": async (context) =>
    (await import("./prune-cache-cli.js")).evalPruneCacheCommand(context),
  surfaces: async (context) => (await import("./surfaces-cli.js")).evalSurfacesCommand(context),
  "mine-traces": async (context) => (await import("./mine-cli.js")).evalMineTracesCommand(context),
  "score-traces": async (context) =>
    (await import("./score-cli.js")).evalScoreTracesCommand(context),
  "find-provenance": async (context) =>
    (await import("./find-provenance-cli.js")).evalFindProvenanceCommand(context),
  show: async (context) => (await import("./show-cli.js")).evalShowCommand(context),
  diff: async (context) => (await import("./diff-cli.js")).evalDiffCommand(context),
  matrix: async (context) => (await import("./matrix-cli.js")).evalMatrixCommand(context),
  "shadow-replay": async (context) =>
    (await import("./shadow-cli.js")).evalShadowReplayCommand(context),
  triage: async (context) => (await import("./triage-cli.js")).evalTriageCommand(context),
  ui: async (context) => (await import("./ui-cli.js")).evalUiCommand(context),
  "rescore-baseline": async (context) =>
    (await import("./rescore-cli.js")).evalRescoreBaselineCommand(context),
  calibrate: async (context) => (await import("./calibrate-cli.js")).evalCalibrateCommand(context),
  certify: async (context) => (await import("./certify-cli.js")).evalCertifyCommand(context),
};

/** `agboss eval run | show | plan | status | …` (#396 S4, #397, #870, #1030, #863): the subcommand the CLI parsed, first of the positionals; an unknown one never gets here (`usage.unknown-command`, exit 2). */
export const handle: CommandHandler = async (context) => {
  const [subcommand = ""] = context.positionals;
  const loaded = Object.hasOwn(LOADED, subcommand) ? LOADED[subcommand] : undefined;
  if (loaded === undefined) throw new Error(`not an eval subcommand: ${subcommand}`);
  return loaded(context);
};
