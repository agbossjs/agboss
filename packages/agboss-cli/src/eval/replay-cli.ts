import { createHash } from "node:crypto";
import { dirname } from "node:path";
import {
  checkEvalSuite,
  JudgeGateTrigger,
  judgeReplayManifestOf,
  modelJudgesOf,
  nodeReplayManifestOf,
  stepNodesOf,
  stepReplayManifestOf,
  EvalWorkers,
  type ChaosOptions,
  type EvalReplay,
  type EvalRunOptions,
  type FoundEvalSuite,
  type ReplayManifest,
  type ReplayWorld,
} from "@agboss/core/internal";
import { tsconfigDigestOf } from "../build.js";
import { assembleApplication, type CliApplication } from "../cli/cli-application.js";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { analyse } from "./approve-analysis.js";
import { attestedCacheFor, NOT_ATTESTED, type AttestedCache } from "./cache-attestation.js";
import { policyTextOf, replayWindowOf } from "./policy-text.js";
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
 * - a pull request: only from a cache an attester signed (`cache-attestation.json`, checked against the base branch's
 *   registry and the external pin: `cache-attestation.ts`), for `eval.replayCacheTtl` or 24 hours; a cache nobody signed, or
 *   one whose signature does not check, is not read at all, and a pull request never writes it;
 * - `release` and `schedule`, and every holdout run: never. `--no-replay-cache` turns it off anywhere.
 */

const COMMAND = "eval run";

/** The window a pull request's policy gives: the BASE branch's `gates.yaml` alone, never the tree under review's. */
const pullRequestTtlOf = (context: CommandContext, root: string): number | undefined =>
  replayWindowOf(policyTextOf(context, root, JudgeGateTrigger.PullRequest), "pull-request");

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
      // a pull request's window is the base branch's policy, never longer than a day (#863 part C)
      return how.isAttested
        ? Math.min(how.policyTtlMs ?? DEFAULT_LOCAL_TTL_MS, DEFAULT_LOCAL_TTL_MS)
        : 0;
    case JudgeGateTrigger.Release:
    case JudgeGateTrigger.Schedule:
      return 0;
  }
}

/**
 * What a pull request knows of the attestation of the cache, said once: a forged or broken one is a warning, the run goes
 * live. Other triggers need none, and read no attestation.
 */
export function attestedOfRun(
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
): AttestedCache {
  const attested = attestedCacheFor(context, root, trigger);
  if (attested.problem !== undefined)
    context.warn(
      `[eval.cache-attestation] the replay cache is not trusted: ${attested.problem}; every step runs live`,
    );
  return attested;
}

/** The ttl a `eval run` asks for, from its flags, the trigger and the policy; `0` without `--replay-unchanged`. */
export function runReplayTtlOf(
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
  attested: AttestedCache = NOT_ATTESTED,
): number {
  if (!replayAskedOf(context)) return 0;
  return replayTtlMsOf(trigger, {
    policyTtlMs:
      trigger === JudgeGateTrigger.PullRequest
        ? pullRequestTtlOf(context, root)
        : replayWindowOf(policyTextOf(context, root, trigger)),
    isAttested: attested.isAttested,
  });
}

/** How old a verdict may be that a rescore takes from the cache (#871): the trigger's rule, whatever `--replay-unchanged` says. */
export const rescoreTtlOf = (
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
  attested: AttestedCache,
): number =>
  replayTtlMsOf(trigger, {
    policyTtlMs:
      trigger === JudgeGateTrigger.PullRequest
        ? pullRequestTtlOf(context, root)
        : replayWindowOf(policyTextOf(context, root, trigger)),
    isAttested: attested.isAttested,
  });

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
  attested: AttestedCache = NOT_ATTESTED,
): number {
  const trigger = gated.trigger ?? triggerOf(context);
  // the tree under review wrote the policy the gate read: a pull request takes the base branch's instead
  if (trigger === JudgeGateTrigger.PullRequest)
    return replayTtlMsOf(trigger, {
      policyTtlMs: pullRequestTtlOf(context, rootOf(context, loaded.path.file)),
      isAttested: attested.isAttested,
    });
  if (gated.replayTtlMs !== undefined)
    return replayTtlMsOf(trigger, {
      policyTtlMs: gated.replayTtlMs,
      isAttested: attested.isAttested,
    });
  return runReplayTtlOf(context, rootOf(context, loaded.path.file), trigger, attested);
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
  const trigger = how.gated.trigger ?? triggerOf(context);
  const attested = attestedOfRun(context, rootOf(context, loaded.path.file), trigger);
  const ttlMs = gatedReplayTtlOf(context, loaded, how.gated, attested);
  return {
    meter: meterOf(how.options),
    workers: new EvalWorkers(how.concurrency),
    replay:
      ttlMs > 0
        ? await replaySessionOf(context, loaded, suites, { ttlMs, chaos: how.chaos, attested })
        : undefined,
  };
}

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The manifests of a run's suites: a suite of one node's node, a workflow suite's steps by node, every model judge. */
interface Manifests {
  readonly nodes: Map<string, ReplayManifest | undefined>;
  readonly steps: Map<string, ReplayManifest>;
  readonly judges: Map<string, ReplayManifest>;
}

/** What one suite rests on: its node (a suite of one node) or the agents and model routers of its workflow, and its model judges. */
async function addManifestsOf(
  into: Manifests,
  world: ReplayWorld,
  found: FoundEvalSuite,
  meta: ReturnType<typeof checkEvalSuite>,
): Promise<void> {
  if (isNodeSuite(found)) into.nodes.set(found.name, await nodeReplayManifestOf(world, meta));
  else
    for (const node of stepNodesOf(world.assembled, meta))
      into.steps.set(`${found.name}\0${node.id}`, await stepReplayManifestOf(world, meta, node));
  for (const judge of modelJudgesOf(meta))
    into.judges.set(
      `${found.name}\0${judge.meta.name}`,
      judgeReplayManifestOf(world, judge.cls, meta),
    );
}

/** A run's replay session over the project's cache folder; its manifests are made here, once, from the project as it is now. */
export async function replaySessionOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  how: {
    readonly ttlMs: number;
    readonly chaos?: ChaosOptions | undefined;
    readonly attested?: AttestedCache | undefined;
  },
): Promise<EvalReplay> {
  const root = rootOf(context, loaded.path.file);
  const store = replayStoreOf(root, how.attested?.file, how.attested?.isReadOnly);
  const profile = textOption(context.values, "profile");
  const assembled = await assembleApplication(context, loaded, profile, { withoutSecrets: true });
  const source = contextOf(root, loaded.path.file);
  const analysed = await analyse(context, COMMAND);
  const runtime = runtimeIdentityOf(root);
  const manifests: Manifests = { nodes: new Map(), steps: new Map(), judges: new Map() };
  for (const found of suites) {
    const world: ReplayWorld = {
      assembled,
      env: context.io.env,
      sourceDigestOf: (cls) => source.sourceDigestOf?.(cls),
      closureOf: source.closureOf,
      runtime: { ...runtime, tsconfigDigest: tsconfigDigestOf(root) },
      files: { dir: dirname(found.file) },
      judgeSurfaceOf: (name) => analysed.surfaces.get(`judge:${name}`)?.hash,
    };
    await addManifestsOf(manifests, world, found, checkEvalSuite(loaded.application, found.suite));
  }
  return {
    ttlMs: how.ttlMs,
    now: () => new Date(),
    store,
    profile,
    chaos: how.chaos === undefined ? undefined : digestOf(JSON.stringify(how.chaos)),
    caseIdentityOf: (suite, caseName) => analysed.surfaces.get(`case:${suite}/${caseName}`)?.hash,
    manifestOfNode: (suite) => manifests.nodes.get(suite),
    manifestOfStep: (suite, node) => manifests.steps.get(`${suite}\0${node}`),
    manifestOfJudge: (suite, judge) => manifests.judges.get(`${suite}\0${judge}`),
    decisions: [],
  };
}
