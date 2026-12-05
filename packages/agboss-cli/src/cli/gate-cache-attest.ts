import { writeCacheAttestation } from "../eval/cache-attestation.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { applicationPathOf } from "./application-path.js";
import type { CommandContext } from "./context.js";
import { CliError, EXIT_CODES } from "./errors.js";
import { evalStage as evaluate, type EvalStage } from "./gate-eval-stage.js";
import type { HoldoutStage } from "./gate-eval-holdout.js";
import type { Stop } from "./gate-stop.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The attestation of the eval cache at the end of `gate run protected` (#863 part C, decision 142): once the eval stage
 * passed, the attester's key — CI's own, `--attest-key` or `AGBOSS_ATTESTER_KEY_PATH`, never a pull request's — signs the
 * digests of what the stage left in `.agboss/eval-cache/`, so a pull request may replay it. A project with no key named, no
 * signers registry or no cache has nothing to attest and the gate says nothing of it.
 */

/** What the stage came to; none when there was nothing to attest. */
export interface CacheAttestStage {
  readonly stage: {
    readonly stage: string;
    readonly status: "passed" | "failed";
    readonly exitCode: number;
  };
  readonly stop?: Stop;
}

/** The stage, or `undefined` where there is nothing to attest. */
export function cacheAttestStage(context: CommandContext, now: Date): CacheAttestStage | undefined {
  const name = "cache-attest";
  try {
    const root = rootOf(context, applicationPathOf(context).file);
    return writeCacheAttestation(context, root, now) === "skipped"
      ? undefined
      : { stage: { stage: name, status: "passed", exitCode: 0 } };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return {
      stage: { stage: name, status: "failed", exitCode: EXIT_CODES[error.kind] },
      stop: { failure: error, failedStage: name },
    };
  }
}

/** What the eval stage came to, and the attestation of the cache it left when there was one. */
export interface AttestedEvalStage extends EvalStage {
  readonly attest?: CacheAttestStage["stage"];
}

/**
 * The eval stage and, where it passed on a protected ref, the attestation of its cache. A cache that cannot be attested
 * (the key is no attester's, a link in the attestation's place) stops the gate with the layer's exit code, as the attest
 * stage of a build does.
 */
export async function evalStage(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  holdout: HoldoutStage,
): Promise<AttestedEvalStage> {
  const evaluated = await evaluate(context, trigger, policy, holdout);
  if (trigger !== "protected" || evaluated.stop !== undefined) return evaluated;
  const attested = cacheAttestStage(context, new Date());
  return attested === undefined
    ? evaluated
    : {
        ...evaluated,
        attest: attested.stage,
        ...(attested.stop === undefined ? {} : { stop: attested.stop }),
      };
}

/** The stages the eval stage ran, in order: its own, then the attestation's. */
export const stagesOf = (
  evaluated: AttestedEvalStage | undefined,
): readonly CacheAttestStage["stage"][] =>
  evaluated === undefined
    ? []
    : [evaluated.report, ...(evaluated.attest === undefined ? [] : [evaluated.attest])];

export { withEval } from "./gate-eval-stage.js";
