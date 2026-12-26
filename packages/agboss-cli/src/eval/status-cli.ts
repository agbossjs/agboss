import {
  checkEvalSuite,
  groupChanges,
  JudgeGateTrigger,
  loadEvalSuites,
  planOfSuite,
  waitingOf,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import { EvalRunMode, EvalTier } from "@agboss/core/eval";
import { assemble, problemText, type CheckProblem } from "../cli/check-problems.js";
import {
  assembleApplication,
  loadCliApplication,
  type CliApplication,
} from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  trustedEnvOf,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { versionsAt } from "../cli/version.js";
import { skillsWarningText } from "../skills/lines.js";
import { versionLines, versionSkew } from "../skills/report.js";
import { reasonsLineOf } from "./affected.js";
import { cacheOf, freshnessOf, nextStepOf, type StatusSuite } from "./status-parts.js";
import { judgesOf, type StatusJudge } from "./status-judges.js";
import { baselineSourceOf } from "./affected-baseline.js";
import { selectionOf } from "./affected-cli.js";
import { analyse } from "./approve-analysis.js";
import { affectedTriggerOf } from "./judge-gate-trust.js";
import { draftsOf } from "./review-list.js";
import { statesOf } from "./review-cli.js";
import { isNodeSuite } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * `agboss eval status [--profile <name>] [--json]` (#863, decision 109): where the project's evaluation stands, at
 * $0 — the versions of the CLI, of `@agboss/core` and of the skills, whether the application checks, one entry per
 * suite (its kind, its cases, whether its baseline is there and still measured against what the project is now),
 * what waits for a signature and the drafts, the derived cache's size, and the exact next command. It reads the
 * project; nothing runs and no key is needed. The JSON is `agboss.eval-status`.
 */

export const EVAL_STATUS_KIND = "agboss.eval-status";
export const EVAL_STATUS_SCHEMA_VERSION = 1;

const COMMAND = "eval status";

const sortedByName = (suites: readonly FoundEvalSuite[]): FoundEvalSuite[] =>
  [...suites].sort((a, b) => (a.name < b.name ? -1 : 1));

/** Each suite of the application with its cases and its baseline's freshness; the baselines are read as `--affected` reads them. */
async function suitesOf(
  context: CommandContext,
  loaded: CliApplication,
  found: readonly FoundEvalSuite[],
  drafts: ReturnType<typeof draftsOf>,
): Promise<StatusSuite[]> {
  const isLocal =
    affectedTriggerOf(trustedEnvOf(context.io), JudgeGateTrigger.Local) === JudgeGateTrigger.Local;
  const chosen =
    isLocal && found.length > 0
      ? await selectionOf(context, loaded, found, {
          tier: EvalTier.Full,
          ref: "",
          trigger: JudgeGateTrigger.Local,
        })
      : [];
  const decided = new Map(chosen.map((one) => [one.suite, one] as const));
  return found.map((one) => {
    const baseline = baselineSourceOf(context, one.name, EvalTier.Full, undefined);
    const selection = decided.get(one.name);
    const plan = planOfSuite(checkEvalSuite(loaded.application, one.suite), {
      mode: EvalRunMode.FastGate,
      tier: EvalTier.Full,
    });
    return {
      suite: one.name,
      kind: isNodeSuite(one) ? "node" : "workflow",
      cases: plan.cases.length,
      baseline: {
        file: baseline.file,
        freshness: freshnessOf(baseline.standing.kind, selection?.isAffected),
      },
      reasons: selection?.isAffected === true ? selection.reasons : [],
      drafts: drafts.find((listing) => listing.suite === one.name)?.drafts ?? 0,
      ...(selection?.isFeaturesUnknown === true ? { isFeaturesUnknown: true as const } : {}),
    };
  });
}

/** What the command says to a person. */
function printStatus(
  context: CommandContext,
  state: {
    readonly checkProblems: readonly CheckProblem[];
    readonly suites: readonly StatusSuite[];
    readonly waiting: number;
    readonly drafts: number;
    readonly cache: ReturnType<typeof cacheOf>;
    readonly next: ReturnType<typeof nextStepOf>;
    readonly judges: readonly StatusJudge[];
  },
): void {
  const { checkProblems } = state;
  context.say(
    checkProblems.length === 0
      ? "check: the application assembles"
      : `check: ${String(checkProblems.length)} problem(s)`,
  );
  for (const problem of checkProblems.slice(0, 5)) context.say(`  ${problemText(problem)}`);
  for (const one of state.suites)
    context.say(
      `${one.suite}  ${one.kind}  ${String(one.cases)} cases  baseline ${one.baseline.freshness}${one.reasons.length === 0 ? "" : `  ← ${reasonsLineOf(one.reasons)}`}`,
    );
  for (const one of state.judges)
    context.say(
      `judge ${one.judge}  ledger ${one.ledger}  fixtures ${String(one.fixtures.mustPass)}/${String(one.fixtures.mustFail)}/${String(one.fixtures.adversarial)} (+${String(one.fixtures.drafts)} drafts)  gate ${one.gate.status}  labels ${String(one.labels)}  baseline ${one.baseline}`,
    );
  const unknown = state.suites.filter((one) => one.isFeaturesUnknown === true);
  if (unknown.length > 0)
    context.say(
      `feature staleness unknown for ${unknown.map((one) => one.suite).join(", ")}: the baseline was made before decision feature versions were recorded (save it anew to track them); nothing fails for it`,
    );
  context.say(
    `${String(state.waiting)} item(s) wait for a signature; ${String(state.drafts)} draft(s); cache ${String(state.cache.files)} file(s), ${String(state.cache.bytes)} bytes`,
  );
  context.say(`next: ${state.next.command}  (${state.next.why})`);
}

/** The `agboss.eval-status` document. */
function resultOf(state: {
  readonly versions: ReturnType<typeof versionsAt>;
  readonly checkProblems: readonly CheckProblem[];
  readonly profile: string | undefined;
  readonly suites: readonly StatusSuite[];
  readonly analysis: Awaited<ReturnType<typeof analyse>>;
  readonly drafts: ReturnType<typeof draftsOf>;
  readonly cache: ReturnType<typeof cacheOf>;
  readonly next: ReturnType<typeof nextStepOf>;
  readonly waiting: ReturnType<typeof waitingOf>;
  readonly judges: readonly StatusJudge[];
}): Record<string, unknown> {
  return {
    kind: EVAL_STATUS_KIND,
    schemaVersion: EVAL_STATUS_SCHEMA_VERSION,
    versions: state.versions,
    check: {
      isOk: state.checkProblems.length === 0,
      problems: state.checkProblems.map((one) => ({ code: one.code, message: one.message })),
    },
    ...(state.profile === undefined ? {} : { profile: state.profile }),
    suites: state.suites,
    judges: state.judges,
    review: {
      waiting: state.waiting.length,
      groups: groupChanges(state.waiting).length,
      states: statesOf(state.analysis.statuses),
      signingInitialized: state.analysis.trust.registry !== undefined,
    },
    drafts: state.drafts,
    cache: state.cache,
    next: state.next,
  };
}

export async function evalStatusCommand(context: CommandContext): Promise<CommandOutcome> {
  const loaded = await loadCliApplication(context);
  const profile = textOption(context.values, "profile");
  const versions = versionsAt(context.io.cwd);
  const skew = versionSkew(versions);
  const assembly = await assemble(loaded.path.shown, () =>
    assembleApplication(context, loaded, profile, { withoutSecrets: true }),
  );
  const checkProblems = assembly.kind === "ok" ? [] : assembly.problems;
  const found = sortedByName(await loadEvalSuites(loaded.application, loadOptions(context)));
  const analysis = await analyse(context, COMMAND, { withSourceProblems: false });
  const drafts = draftsOf(analysis.suiteFiles);
  const suites = await suitesOf(context, loaded, found, drafts);
  const waiting = waitingOf(analysis.statuses, analysis.surfaces);
  const judges = judgesOf(context, loaded.application, found, analysis);
  const cache = cacheOf(rootOf(context, loaded.path.file));
  const next = nextStepOf({
    checkProblems: checkProblems.length,
    suites,
    waiting: waiting.length,
    isCacheTracked: cache.isTrackedInGit,
  });
  for (const line of versionLines(versions)) context.say(line);
  if (skew !== undefined) context.warn(skillsWarningText(skew));
  printStatus(context, {
    checkProblems,
    suites,
    waiting: waiting.length,
    drafts: drafts.reduce((sum, one) => sum + one.drafts, 0),
    cache,
    next,
    judges,
  });
  return {
    result: resultOf({
      versions,
      checkProblems,
      profile,
      suites,
      analysis,
      drafts,
      cache,
      next,
      waiting,
      judges,
    }),
  };
}
