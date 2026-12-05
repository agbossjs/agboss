import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkEvalSuite,
  effectiveTtlOf,
  gateSuiteJudges,
  ItemState,
  JudgeGateTrigger,
  judgeGateTtlOf,
  modelJudgesOf,
  policyOfYaml,
  unapprovedFixtureProblems,
  type BuiltApplication,
  type FoundEvalSuite,
  type JudgeGateStore,
  type JudgeGateVerdict,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { JudgeGateOutcome, JudgeGateProfile } from "@agboss/core/eval";
import { textOption, flagOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { unapprovedFixturesError } from "./judge-gate-errors.js";
import { CliError, usageError } from "../cli/errors.js";
import { analyse } from "./approve-analysis.js";
import { fixturesFileOf, requireSignedFixtures } from "./judge-gate-fixtures.js";
import { judgeGateTriggerOf } from "./judge-gate-trust.js";

/**
 * The Judge Gate before `eval run` (#871): every model judge of the suite is verified on its approved
 * held-out fixtures before it scores anything. A judge that is not reliable blocks the run with exit 8
 * (`eval.judge-unreliable`, `eval.judge-inconclusive`; exit 7 for `judge.unapproved-fixtures`, the approvals' state) — the agents
 * are never blamed. A reliable verdict is cached in `.agboss/eval-cache/` for `judgeGateTtl`
 * (`gates.yaml`, or `--judge-gate-ttl`, else 24 hours for a local run); `protected`, `release` and `schedule` gates ask for a ttl of `0`.
 * The cache lives in the working tree, which a change under review can write: only a person's own run
 * on a terminal that asked for it (`--trigger local`) reads it, and every entry is bound to the judge's surface hash, the digest of the
 * fixtures and the profile. Locally an agent can still write an entry that carries all three — it skips
 * one local gate run and nothing else (CI never reads the cache; a ledger signature is what a gate trusts).
 * The fixtures a judge is gated on are checked against the `fixtures` part of the surface the ledger
 * signed. `gate run <trigger>` passes its own trigger (#1464); `eval run` reads it from the options and the
 * terminal (`judgeGateTriggerOf`).
 */

const COMMAND = "eval run";

/** What a person's own local run reuses a reliable verdict for when neither `--judge-gate-ttl` nor `gates.yaml` says (decision 96): 24 hours, so a repeat costs $0. */
export const DEFAULT_LOCAL_TTL_MS = 24 * 60 * 60 * 1000;

/** `judgeGateTtl` of `gates.yaml` (`eval.judgeGateTtl`, else the project-wide line), in milliseconds; the local default where it says none. */
function policyTtlOf(root: string): number {
  const file = ["gates.yaml", "gates.yml"].map((name) => join(root, name)).find(existsSync);
  if (file === undefined) return DEFAULT_LOCAL_TTL_MS;
  const policy = policyOfYaml(readFileSync(file, "utf8")) as {
    judgeGateTtl?: unknown;
    eval?: { judgeGateTtl?: unknown };
  } | null;
  const given = policy?.eval?.judgeGateTtl ?? policy?.judgeGateTtl;
  return given === undefined ? DEFAULT_LOCAL_TTL_MS : (judgeGateTtlOf(given) ?? 0);
}

export function ttlOf(context: CommandContext, root: string, trigger: JudgeGateTrigger): number {
  const given = textOption(context.values, "judge-gate-ttl");
  const ttl = given === undefined ? policyTtlOf(root) : judgeGateTtlOf(given);
  if (ttl === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --judge-gate-ttl needs a duration (30m, 24h, 7d) or 0, got "${given ?? ""}"`,
    );
  return effectiveTtlOf(trigger, ttl);
}

function runsOf(context: CommandContext): number {
  const given = textOption(context.values, "judge-gate-runs");
  if (given === undefined) return 1;
  const runs = Number(given);
  if (Number.isInteger(runs) && runs >= 1) return runs;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --judge-gate-runs needs a whole number from 1, got "${given}"`,
  );
}

/** `--trigger` accepts only `local`; the rest of the decision is `judgeGateTriggerOf`. */
export function triggerOf(context: CommandContext): JudgeGateTrigger {
  const given = textOption(context.values, "trigger");
  if (given !== undefined && given !== "local")
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --trigger accepts only "local", got "${given}"`,
    );
  return judgeGateTriggerOf({
    env: trustedEnvOf(context.io),
    stdinIsTTY: context.io.stdinIsTTY,
    trigger: given,
  });
}

/** What the gate says of the suite's judges: warnings to print; a block is thrown. */
export interface JudgeGateResult {
  readonly warnings: readonly string[];
  readonly verdicts: readonly {
    readonly judge: string;
    readonly outcome: JudgeGateOutcome;
    readonly source: string;
  }[];
}

/** Whether the run was asked to go without the gate; refuses it where a baseline would rest on it. */
export function isGateSkipped(context: CommandContext): boolean {
  const skip = flagOption(context.values, "skip-judge-gate");
  if (skip && textOption(context.values, "save-baseline") !== undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--skip-judge-gate and --save-baseline cannot be given together: a baseline rests on judges that were verified",
    );
  return skip;
}

/** The coverage problems of the suite's judges: too few fixtures, or a judge the ledger has not signed. */
function coverageProblemsOf(
  analysed: Awaited<ReturnType<typeof analyse>>,
  found: FoundEvalSuite,
  judges: ReturnType<typeof modelJudgesOf>,
  profile: JudgeGateProfile,
) {
  return judges.flatMap(({ meta: record }) =>
    unapprovedFixtureProblems(
      {
        judge: record.name,
        isApproved:
          analysed.trust.registry === undefined
            ? undefined
            : analysed.statuses.find((one) => one.itemId === `judge:${record.name}`)?.state ===
              ItemState.Approved,
        fixtures: fixturesFileOf(found.file, record.name).fixtures,
      },
      profile,
    ),
  );
}

/** The file store of verdicts in `.agboss/eval-cache/`. */
export function storeOf(root: string, ttlMs: number): JudgeGateStore {
  const dir = join(root, ".agboss", "eval-cache");
  return {
    ttlMs,
    now: new Date(),
    read: (key: string): unknown => {
      try {
        return JSON.parse(readFileSync(join(dir, key), "utf8")) as unknown;
      } catch {
        return undefined;
      }
    },
    write: (key: string, entry: unknown): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, key), `${JSON.stringify(entry, null, 2)}\n`);
    },
  };
}

/** The first judge that may not score, as the exit-8 error that says why. */
function blockOf(verdicts: readonly JudgeGateVerdict[]): CliError | undefined {
  const one = verdicts.find((verdict) => verdict.report.outcome !== JudgeGateOutcome.Reliable);
  if (one === undefined) return undefined;
  const unreliable = one.report.outcome === JudgeGateOutcome.Unreliable;
  const wrong =
    one.report.wrongFixtures.length === 0
      ? ""
      : ` (wrong on: ${one.report.wrongFixtures.join(", ")})`;
  return new CliError(
    "eval-blocked",
    unreliable ? "eval.judge-unreliable" : "eval.judge-inconclusive",
    `judge ${one.judge} is ${one.report.outcome}: ${one.report.problems.map((p) => `[${p.code}] ${p.message}`).join("; ")}${wrong} — what it scores is not trusted; no agent is blamed`,
  );
}

/** Runs the gate on the suite's model judges; throws exit 8 when one may not score. */
export async function judgeGateOf(
  context: CommandContext,
  built: BuiltApplication,
  found: FoundEvalSuite,
  application: Class,
  trigger: JudgeGateTrigger = triggerOf(context),
): Promise<JudgeGateResult> {
  const meta = checkEvalSuite(application, found.suite);
  const judges = modelJudgesOf(meta);
  if (judges.length === 0) return { warnings: [], verdicts: [] };
  const profile =
    trigger === JudgeGateTrigger.Protected || trigger === JudgeGateTrigger.Release
      ? JudgeGateProfile.Strict
      : JudgeGateProfile.Bootstrap;
  const analysed = await analyse(context);
  requireSignedFixtures(
    found.file,
    judges.map((one) => one.meta.name),
    analysed.surfaces,
  );
  const problems = coverageProblemsOf(analysed, found, judges, profile);
  if (problems.length > 0) throw unapprovedFixturesError(problems);
  const verdicts = await gateSuiteJudges(built, meta, {
    profile,
    runs: runsOf(context),
    fixturesOf: (judge) => fixturesFileOf(found.file, judge).fixtures,
    surfaceHashOf: (judge) => {
      const surface = analysed.surfaces.get(`judge:${judge}`);
      if (surface === undefined) throw new Error(`no surface for judge ${judge}`);
      return surface.hash;
    },
    store: storeOf(analysed.root, ttlOf(context, analysed.root, trigger)),
  });
  const blocked = blockOf(verdicts);
  if (blocked !== undefined) throw blocked;
  return {
    warnings: verdicts.flatMap((one) => one.report.warnings.map((w) => `${one.judge}: ${w}`)),
    verdicts: verdicts.map((one) => ({
      judge: one.judge,
      outcome: one.report.outcome,
      source: one.source,
    })),
  };
}

/** The warnings the gate leaves — or, with `--skip-judge-gate`, the notice that the run is unverified. */
export async function gateWarningsOf(
  context: CommandContext,
  built: BuiltApplication,
  found: FoundEvalSuite,
  application: Class,
  trigger?: JudgeGateTrigger,
): Promise<readonly string[]> {
  if (flagOption(context.values, "skip-judge-gate"))
    return ["--skip-judge-gate: the model judges were not verified — this run is unverified"];
  return (await judgeGateOf(context, built, found, application, trigger)).warnings;
}
