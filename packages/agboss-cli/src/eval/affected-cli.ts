import {
  checkEvalSuite,
  JudgeGateTrigger,
  SurfaceError,
  type FoundEvalSuite,
  type Surface,
  type TargetIdentity,
} from "@agboss/core/internal";
import { EvalTier } from "@agboss/core/eval";
import type { Class } from "@agboss/core";
import type { CliApplication } from "../cli/cli-application.js";
import { textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import {
  affectedReasonsOf,
  isAffectedIgnoredBy,
  type AffectedReason,
  type SuiteStanding,
} from "./affected.js";
import { affectedTriggerOf } from "./judge-gate-trust.js";
import { usageError } from "../cli/errors.js";
import { baselineSourceOf, type BaselineSource } from "./affected-baseline.js";
import { policySurfaceOf } from "./project-policy.js";
import { applicationIdentityOf } from "./application-identity.js";
import { targetIdentityOfFound } from "./target-identity.js";
import { runtimeIdentityOf } from "./runtime-identity.js";
import type { BaselineRuntime } from "./baseline-compact.js";
import { contextOf, type SourceContext } from "./source-context.js";
import { rootOf } from "./surfaces-cli.js";
import { surfacesOfFound, type SurfaceWork } from "./suite-surfaces-cli.js";

/**
 * The reading half of `--affected` (#863): the surfaces, code closures and runtime identity the project has
 * now, and the baseline of each suite on disk or at a git ref — handed to `affectedReasonsOf`. Nothing runs
 * and no model is called.
 */

/** What `--affected` decided of one suite. */
export interface SuiteSelection {
  readonly suite: string;
  readonly isAffected: boolean;
  readonly reasons: readonly AffectedReason[];
  readonly baseline: BaselineSource;
}

/** `--affected [<base-ref>]`: the ref it names, the empty text for none (the baselines on disk); `undefined` without the option. */
export const affectedOptionOf = (context: CommandContext): string | undefined =>
  textOption(context.values, "affected");

/** The classes a collection asked a digest for, by name. */
class Touched {
  readonly classes = new Map<string, Class>();
  note(cls: Class): void {
    this.classes.set(cls.name, cls);
  }
}

const isNode = (application: Class, found: FoundEvalSuite): boolean =>
  checkEvalSuite(application, found.suite).target !== undefined;

/** The ids of the cases of `suite` of the tier: a core section holds the core cases only, the full one every case. */
function caseIdsOf(application: Class, found: FoundEvalSuite, tier: EvalTier): ReadonlySet<string> {
  const meta = checkEvalSuite(application, found.suite);
  return new Set(
    meta.cases
      .filter(
        (written) => tier === EvalTier.Full || (written.tier ?? EvalTier.Core) === EvalTier.Core,
      )
      .map((written) => `case:${found.name}/${written.name}`),
  );
}

const hashesOf = (
  surfaces: readonly Surface[],
  keep: (itemId: string) => boolean,
): Record<string, string> =>
  Object.fromEntries(
    surfaces.filter((one) => keep(one.itemId)).map((one) => [one.itemId, one.hash]),
  );

/** The project's policy surface; the failure when it cannot be hashed. It digests files, never a class: no closure to track. */
function policyOf(
  root: string,
  known: SourceContext,
): { readonly surface?: Surface; readonly failure?: string } {
  try {
    return { surface: policySurfaceOf(root, known) };
  } catch (error) {
    if (!(error instanceof SurfaceError)) throw error;
    return { failure: error.message };
  }
}

/** What the project is, one for all its suites. */
interface Shared {
  readonly root: string;
  readonly known: SourceContext;
  readonly runtime: BaselineRuntime;
  readonly policy: ReturnType<typeof policyOf>;
  readonly work: SurfaceWork;
}

/** The surfaces a collection makes, or why they cannot be hashed. */
async function hashedOf(
  collect: () => Promise<readonly Surface[]>,
): Promise<{ readonly surfaces: readonly Surface[]; readonly failure?: string }> {
  try {
    return { surfaces: await collect() };
  } catch (error) {
    if (!(error instanceof SurfaceError)) throw error;
    return { surfaces: [], failure: error.message };
  }
}

/** The runtime with the digest of the target of a node suite (decision 145); a target that cannot be pinned has none, and says which parts. */
function identityOf(
  runtime: BaselineRuntime,
  target: TargetIdentity | undefined,
): Pick<SuiteStanding, "runtime" | "targetUnpinned"> {
  if (target === undefined) return { runtime };
  if (target.digest === undefined) return { runtime, targetUnpinned: Object.keys(target.unpinned) };
  return { runtime: { ...runtime, targetDigest: target.digest } };
}

/** What one suite is now: its surfaces of the tier, how far the analyzer vouches for the code behind them, the runtime. */
async function standingOf(
  context: CommandContext,
  loaded: CliApplication,
  found: FoundEvalSuite,
  how: { readonly tier: EvalTier; readonly shared: Shared },
): Promise<SuiteStanding> {
  const { root, known, runtime, policy, work } = how.shared;
  const touched = new Touched();
  const tracked = {
    ...known,
    sourceDigestOf: (cls: Class) => {
      touched.note(cls);
      return known.sourceDigestOf?.(cls);
    },
  };
  const hashed = await hashedOf(() => surfacesOfFound(context, loaded, tracked, found, work));
  const isNodeSuite = isNode(loaded.application, found);
  // a node suite runs its target alone (decision 145): its identity is in the standing, through the same tracked digests
  const target = isNodeSuite
    ? await targetIdentityOfFound(context, loaded, tracked, found, work)
    : undefined;
  const unhashable = policy.failure ?? hashed.failure;
  const surfaces = hashed.surfaces;
  // a suite's file is not reached from the application: its class needs no digest, only a closure that is incomplete is a finding
  if (known.closureOf(found.suite) === "unknown") touched.classes.delete(found.suite.name);
  const cases = caseIdsOf(loaded.application, found, how.tier);
  const classes = [...touched.classes.values()];
  // a workflow suite runs on the whole application (#863): its identity is in the standing too
  const application = isNodeSuite
    ? undefined
    : applicationIdentityOf(root, loaded.path.file, loaded.application, known);
  if (application !== undefined) classes.push(loaded.application);
  const namesOf = (state: "incomplete" | "unknown"): string[] =>
    classes.filter((cls) => known.closureOf(cls) === state).map((cls) => cls.name);
  return {
    surfaces: hashesOf(surfaces, (itemId) => !itemId.startsWith("case:") || cases.has(itemId)),
    ...(unhashable === undefined ? {} : { unhashable }),
    incomplete: namesOf("incomplete"),
    missing: namesOf("unknown"),
    ...identityOf(
      {
        ...runtime,
        ...(policy.surface === undefined ? {} : { projectPolicy: policy.surface.hash }),
        ...(application?.digest === undefined ? {} : { applicationDigest: application.digest }),
      },
      target,
    ),
  };
}

/** What each suite is now, by name. */
export async function standingsOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  tier: EvalTier,
): Promise<ReadonlyMap<string, SuiteStanding>> {
  const root = rootOf(context, loaded.path.file);
  const known = contextOf(root, loaded.path.file);
  const shared: Shared = {
    root,
    known,
    runtime: runtimeIdentityOf(root),
    policy: policyOf(root, known),
    work: {},
  };
  const standings = new Map<string, SuiteStanding>();
  for (const found of suites)
    standings.set(found.name, await standingOf(context, loaded, found, { tier, shared }));
  return standings;
}

/** What `--affected` decides of each of `suites`, by name; every suite is affected when the trigger asks for a whole run. */
export async function selectionOf(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  how: { readonly tier: EvalTier; readonly ref: string; readonly trigger?: JudgeGateTrigger },
): Promise<readonly SuiteSelection[]> {
  const trigger = affectedTriggerOf(
    trustedEnvOf(context.io),
    how.trigger ?? JudgeGateTrigger.Local,
  );
  const isWhole = isAffectedIgnoredBy(trigger);
  // outside a person's own local run a baseline in the working tree is not trusted: a change under review can write it
  const isTrusted = trigger === JudgeGateTrigger.Local;
  if (!isWhole && !isTrusted && how.ref === "")
    throw usageError(
      "eval run",
      "usage.option-value",
      "option --affected needs a <base-ref> here: only a local terminal run (--trigger local) may trust the baselines in the working tree",
    );
  const standings = isWhole ? undefined : await standingsOf(context, loaded, suites, how.tier);
  return suites.map((found) => {
    const baseline = baselineSourceOf(context, found.name, how.tier, how.ref);
    const now = standings?.get(found.name);
    const reasons: readonly AffectedReason[] =
      now === undefined
        ? []
        : [
            ...affectedReasonsOf(now, baseline.standing),
            ...(!isTrusted && baseline.isModifiedSinceRef === true
              ? [{ code: "baseline-modified" } as const]
              : []),
          ];
    return { suite: found.name, isAffected: isWhole || reasons.length > 0, reasons, baseline };
  });
}
