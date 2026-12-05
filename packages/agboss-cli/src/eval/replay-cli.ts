import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checkEvalSuite,
  JudgeGateTrigger,
  judgeGateTtlOf,
  judgeReplayManifestOf,
  modelJudgesOf,
  nodeReplayManifestOf,
  policyOfYaml,
  EvalWorkers,
  type ChaosOptions,
  type EvalReplay,
  type EvalRunOptions,
  type FoundEvalSuite,
  type ReplayDecision,
  type ReplayManifest,
  type ReplayWorld,
} from "@agboss/core/internal";
import { tsconfigDigestOf } from "../build.js";
import { assembleApplication, type CliApplication } from "../cli/cli-application.js";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { analyse } from "./approve-analysis.js";
import { DEFAULT_LOCAL_TTL_MS, triggerOf } from "./judge-gate-cli.js";
import { replayStoreOf } from "./replay-store.js";
import { runtimeIdentityOf } from "./runtime-identity.js";
import { contextOf } from "./source-context.js";
import { isNodeSuite, meterOf, type Shared } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * `--replay-unchanged` and what a run reads from the replay cache (#863 PR C, decisions 26, 34 and 40). The trigger
 * decides whether the cache may be read at all, never the working tree and never a flag of a gate:
 *
 * - a person's own `local` run: `--replay-unchanged` asks for it, for `eval.replayCacheTtl` of `gates.yaml` (24 hours
 *   when it says none);
 * - `protected` (`main`): only when the policy opts in with `eval.replayCacheTtl`, bounded by it (default `0`: none), so a
 *   silent drift of a vendor's model is never masked for longer than it names;
 * - a pull request: only from a cache an attester signed (not yet: its replay is off until the cache is attested);
 * - `release` and `schedule`, and every holdout run: never. `--no-replay-cache` turns it off anywhere.
 */

const COMMAND = "eval run";

/** `eval.replayCacheTtl` of `gates.yaml` (else the project-wide line), in milliseconds; `undefined` when it says none. */
function policyTtlOf(root: string): number | undefined {
  const file = ["gates.yaml", "gates.yml"].map((name) => join(root, name)).find(existsSync);
  if (file === undefined) return undefined;
  const policy = policyOfYaml(readFileSync(file, "utf8")) as {
    replayCacheTtl?: unknown;
    eval?: { replayCacheTtl?: unknown };
  } | null;
  const given = policy?.eval?.replayCacheTtl ?? policy?.replayCacheTtl;
  return given === undefined ? undefined : (judgeGateTtlOf(given) ?? 0);
}

/** Whether the person asked for the replay: `--replay-unchanged`, and no `--no-replay-cache`. */
export const replayAskedOf = (context: CommandContext): boolean =>
  flagOption(context.values, "replay-unchanged") && !flagOption(context.values, "no-replay-cache");

/**
 * How old an entry may be at a trigger, in milliseconds; `0` is no replay. The policy's own line, `undefined` when it
 * has none, decides it where the trigger allows the cache at all.
 */
export function replayTtlMsOf(
  trigger: JudgeGateTrigger,
  how: { readonly policyTtlMs: number | undefined; readonly isAttested: boolean },
): number {
  switch (trigger) {
    case JudgeGateTrigger.Local:
      return how.policyTtlMs ?? DEFAULT_LOCAL_TTL_MS;
    case JudgeGateTrigger.Protected:
      return how.policyTtlMs ?? 0;
    case JudgeGateTrigger.PullRequest:
      return how.isAttested ? (how.policyTtlMs ?? 0) : 0;
    case JudgeGateTrigger.Release:
    case JudgeGateTrigger.Schedule:
      return 0;
  }
}

/** The ttl a `eval run` asks for, from its flags, the trigger and the policy; `0` without `--replay-unchanged`. */
export function runReplayTtlOf(
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
): number {
  if (!replayAskedOf(context)) return 0;
  return replayTtlMsOf(trigger, { policyTtlMs: policyTtlOf(root), isAttested: false });
}

/**
 * How old a replayed entry may be in a run of `gate run` or `eval run --all` (#863): a gate's own policy line when it names
 * one, else the flags of a person's run, each through the trigger's rule — a gate never reads a cache a flag of its
 * command line asked for.
 */
export function gatedReplayTtlOf(
  context: CommandContext,
  loaded: CliApplication,
  gated: {
    readonly trigger?: JudgeGateTrigger | undefined;
    readonly replayTtlMs?: number | undefined;
  },
): number {
  const trigger = gated.trigger ?? triggerOf(context);
  if (gated.replayTtlMs !== undefined)
    return replayTtlMsOf(trigger, { policyTtlMs: gated.replayTtlMs, isAttested: false });
  return runReplayTtlOf(context, rootOf(context, loaded.path.file), trigger);
}

/** The meter, the workers and the replay session the suites of one run share (#864, #863). */
export async function sharedOfRun(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  how: {
    readonly options: EvalRunOptions;
    readonly concurrency: number;
    readonly chaos: ChaosOptions | undefined;
    readonly gated: Parameters<typeof gatedReplayTtlOf>[2];
  },
): Promise<Shared> {
  const ttlMs = gatedReplayTtlOf(context, loaded, how.gated);
  return {
    meter: meterOf(how.options),
    workers: new EvalWorkers(how.concurrency),
    replay:
      ttlMs > 0
        ? await replaySessionOf(context, loaded, suites, { ttlMs, chaos: how.chaos })
        : undefined,
  };
}

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A run's replay session over the project's cache folder; its manifests are made here, once, from the project as it is now. */
export async function replaySessionOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  how: { readonly ttlMs: number; readonly chaos?: ChaosOptions | undefined },
): Promise<EvalReplay> {
  const root = rootOf(context, loaded.path.file);
  const store = replayStoreOf(root);
  const profile = textOption(context.values, "profile");
  const assembled = await assembleApplication(context, loaded, profile, { withoutSecrets: true });
  const source = contextOf(root, loaded.path.file);
  const analysed = await analyse(context, COMMAND);
  const runtime = runtimeIdentityOf(root);
  const nodes = new Map<string, ReplayManifest | undefined>();
  const judges = new Map<string, ReplayManifest>();
  for (const found of suites) {
    const meta = checkEvalSuite(loaded.application, found.suite);
    const world: ReplayWorld = {
      assembled,
      env: context.io.env,
      sourceDigestOf: (cls) => source.sourceDigestOf?.(cls),
      closureOf: source.closureOf,
      runtime: { ...runtime, tsconfigDigest: tsconfigDigestOf(root) },
      files: { dir: dirname(found.file) },
      judgeSurfaceOf: (name) => analysed.surfaces.get(`judge:${name}`)?.hash,
    };
    if (isNodeSuite(found)) nodes.set(found.name, await nodeReplayManifestOf(world, meta));
    for (const judge of modelJudgesOf(meta))
      judges.set(
        `${found.name}\0${judge.meta.name}`,
        judgeReplayManifestOf(world, judge.cls, meta),
      );
  }
  const decisions: ReplayDecision[] = [];
  return {
    ttlMs: how.ttlMs,
    now: () => new Date(),
    store,
    profile,
    chaos: how.chaos === undefined ? undefined : digestOf(JSON.stringify(how.chaos)),
    caseIdentityOf: (suite, caseName) => analysed.surfaces.get(`case:${suite}/${caseName}`)?.hash,
    manifestOfNode: (suite) => nodes.get(suite),
    manifestOfJudge: (suite, judge) => judges.get(`${suite}\0${judge}`),
    decisions,
  };
}
