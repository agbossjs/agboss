import { ExecutionStatus } from "../../app/types.js";
import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import { expectedErrorCodeOf } from "../suite/expected-error.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { hasRetrievalExpectations, retrievalDataOf } from "../suite/retrieval-expectations.js";
import type { EvalToolExpectations } from "../suite/tool-expectations.js";
import { canonicalOptionsOf, type SurfaceContext } from "./context.js";

/**
 * The protected surface of a case (#1466): everything of it that can change the gate's verdict, as
 * parts. Not the case's name (it is the item's id; a rename is another item, #1031), not its file, not
 * its position in the suite, and not the suite's tier set or other cases.
 */

/** Optional fields a case may carry that are protected the moment they exist (#1453 decisions 37, 52): tier, tags and flags. */
const OPTIONAL_PROTECTED = ["tier", "tags", "cohorts", "isInvariant", "security"] as const;

/** What a case's surface reads that is not in its declaration: digests of files the case names. */
export interface CaseEvidence {
  /** The content digest of the tool cassette of a node suite in `Cassette` mode. */
  readonly toolCassette?: string;
  /** The content digest of the suite's model cassette (VCR), or `absent` when it is not recorded yet. */
  readonly modelCassette?: string;
  /** The content SHA-256 of every `fileFrom` attachment, by the attachment's logical key (#888). */
  readonly attachments?: Readonly<Record<string, string>>;
}

/** The files a case's world reads, as digests; none when it reads none. */
const worldFilesOf = (evidence: CaseEvidence): unknown =>
  evidence.toolCassette === undefined &&
  evidence.modelCassette === undefined &&
  evidence.attachments === undefined
    ? undefined
    : {
        toolCassette: evidence.toolCassette,
        modelCassette: evidence.modelCassette,
        attachments: evidence.attachments,
      };

/** The hooks around a run; none when the case has none. */
const hooksOf = (written: EvalCase): unknown =>
  written.beforeAttempt === undefined && written.afterAttempt === undefined
    ? undefined
    : { before: written.beforeAttempt, after: written.afterAttempt };

/** What a case expects of its retrievals, when it says anything. */
const retrievalOf = (written: EvalCase): unknown =>
  hasRetrievalExpectations(written.retrieval) ? retrievalDataOf(written.retrieval) : undefined;

/** The tier, tags and flags a case carries, whatever it calls them. */
const extrasOf = (written: EvalCase): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(written).filter(([key]) => OPTIONAL_PROTECTED.some((one) => one === key)),
  );

/** The surface of one case of `suite`. */
export function caseSurfaceOf(
  suite: Pick<EvalSuiteMeta, "name" | "tenant" | "execution">,
  written: EvalCase,
  context: SurfaceContext = {},
  evidence: CaseEvidence = {},
): Surface {
  return surfaceOf(
    SurfaceKind.Case,
    itemIdOf.case(suite.name, written.name),
    {
      // what the case runs: the turns' inputs; their scripted pauses and what their own tool calls must be (#886) are
      // parts of their own, because rewriting them changes what is right (#1449: a semantic change), an input does not
      turns: turnsOfCase(written).map((one) => ({ input: one.input })),
      ...perTurn(written, "pauses", (one) => one.pauses),
      ...perTurn(written, "turnTools", toolsOf),
      history: written.history,
      // the effective contexts: the case's own wins as a whole over the suite's defaults (#862)
      contexts: {
        tenant: written.tenant ?? suite.tenant,
        execution: written.execution ?? suite.execution,
      },
      variants: written.variants,
      // the world: what its boundaries answer and the time, and the digests of the files it reads
      world: written.given,
      worldFiles: worldFilesOf(evidence),
      // what it expects
      expected: written.expected,
      expectedStatus: written.expectedStatus ?? ExecutionStatus.Finished,
      // present only for a case that expects its last turn to fail (#886): no other case's surface changes
      ...(written.expectedError === undefined
        ? {}
        : { expectedError: expectedErrorCodeOf(written) }),
      tools: toolsOf(written),
      retrieval: retrievalOf(written),
      judges: written.judges,
      hooks: hooksOf(written),
      ...extrasOf(written),
    },
    canonicalOptionsOf(context),
  );
}

/** A part with one value per turn; present only when some turn has one, so a case with none keeps the surface it had. */
function perTurn(
  written: EvalCase,
  name: string,
  read: (turn: ReturnType<typeof turnsOfCase>[number]) => unknown,
): Record<string, unknown> {
  const values = turnsOfCase(written).map(read);
  return values.some((value) => value !== undefined) ? { [name]: values } : {};
}

/** The tool expectations with each tool's source digest where the context knows one. */
function toolsOf(written: { readonly tools?: EvalToolExpectations }): unknown {
  const tools = written.tools;
  if (tools === undefined) return undefined;
  return {
    required: tools.required,
    forbidden: tools.forbidden,
    invariants: tools.invariants?.map((one) => ({
      tool: one.tool,
      holds: one.holds,
    })),
  };
}
