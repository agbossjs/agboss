import { isDeclarativeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import { SurfaceError } from "../../trust/canonical.js";
import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { canonicalOptionsOf, type SurfaceContext } from "./context.js";

/**
 * The protected surface of a judge (#1466): its prompt identity and model identity (the pure digests of
 * #1466 decision 69), its fixtures and tolerances, and — for a code judge — the digest of its source.
 * An edited judge prompt holds the suites that use it until it is signed again.
 */

/** What the caller resolves for a judge — files read, a profile resolved — and this file digests. */
export interface JudgeEvidence {
  /** `promptIdentityDigest(…)` of a declarative judge's prompt. */
  readonly promptIdentityDigest?: string;
  /** `modelIdentityDigest(…)` of the model it calls, profile-resolved. */
  readonly modelIdentityDigest?: string;
  /** A code judge's source digest with its closure (the shared analyzer). */
  readonly sourceDigest?: string;
  /** The judge's fixtures as the file keeps them (#871), and the tolerances its gate holds it to. */
  readonly fixtures?: unknown;
  readonly tolerances?: unknown;
}

/**
 * The surface of one judge. A declarative judge with no prompt identity, or a code judge with no source
 * digest, fails closed: a surface that silently left the prompt or the code out would let an edit of it pass.
 */
export function judgeSurfaceOf(
  record: Pick<JudgeRecord, "name" | "deps" | "prompt" | "threshold" | "model" | "modelProvider">,
  evidence: JudgeEvidence,
  context: SurfaceContext = {},
): Surface {
  const declarative = isDeclarativeJudge(record);
  if (declarative && evidence.promptIdentityDigest === undefined)
    throw new SurfaceError({
      path: `judge:${record.name}`,
      reason: "a declarative judge needs its prompt identity",
    });
  if (declarative && evidence.modelIdentityDigest === undefined)
    throw new SurfaceError({
      path: `judge:${record.name}`,
      reason: "a declarative judge needs its model identity",
    });
  if (!declarative && evidence.sourceDigest === undefined)
    throw new SurfaceError({
      path: `judge:${record.name}`,
      reason: "a judge with code needs its source digest",
    });
  return surfaceOf(
    SurfaceKind.Judge,
    itemIdOf.judge(record.name),
    {
      form: declarative ? "declarative" : "code",
      threshold: record.threshold,
      prompt: evidence.promptIdentityDigest,
      model: evidence.modelIdentityDigest,
      declaredModel: record.model,
      declaredProvider: record.modelProvider,
      code: evidence.sourceDigest,
      fixtures: evidence.fixtures,
      tolerances: evidence.tolerances,
    },
    canonicalOptionsOf(context),
  );
}
