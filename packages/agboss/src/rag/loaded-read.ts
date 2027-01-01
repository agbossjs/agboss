import { lazyLoad } from "../infrastructure/clock.js";
import { canTellEmpty, hasIndex, isEmptyOf } from "./rag-source.js";
import type { ResolvedRagRetrievalPolicy } from "./retrieval-policy.js";
import {
  EmptyIndexPolicy,
  type RagEmptyOptions,
  type RagRetrieval,
  type RagRetrieveOptions,
} from "./types.js";

/** What reads the passages of a scope: the source's `retrieve`, or (a test's) a stand-in for it. */
export type RagFetch = (
  query: string,
  options: RagRetrieveOptions<unknown>,
) => Promise<RagRetrieval>;

/** What stands in for a source's reads (a test's inline documents): its `retrieve`, and whether a scope has any. */
export interface RagStandIn {
  readonly retrieve: RagFetch;
  /** Absent: it cannot tell, and a search that finds nothing is no match. */
  readonly isEmpty?: (options: RagEmptyOptions) => Promise<boolean>;
}

/** What says that the index a search read holds nothing: the stand-in's, the source's own; none when nothing can tell. */
export const emptyCheckOf = (
  source: object,
  standIn: RagStandIn | undefined,
): RagStandIn["isEmpty"] | undefined => {
  if (standIn !== undefined) return standIn.isEmpty;
  return canTellEmpty(source) ? (options) => isEmptyOf(source, options) : undefined;
};

/**
 * `read`, its empty answer told apart: an index that holds no documents for the scope fails the step
 * (`StepError.RagIndexEmpty`), one whose documents do not match answers nothing. An answer with results asks nothing more.
 */
export function loadedRead(
  meta: { readonly name: string; readonly onEmptyIndex?: EmptyIndexPolicy },
  source: object,
  read: RagFetch,
  isEmpty: RagStandIn["isEmpty"] | undefined,
  policy: ResolvedRagRetrievalPolicy | undefined,
): RagFetch {
  if (isEmpty === undefined || meta.onEmptyIndex === EmptyIndexPolicy.Continue) return read;
  return async (query, options) => {
    const found = await read(query, options);
    if (found.results.length > 0) return found;
    const { assertIndexLoaded } = await lazyLoad(import("./empty-index.js"));
    const about = { rag: meta.name, hasIndex: hasIndex(source), isEmpty };
    await assertIndexLoaded(about, found, { ...options, retrieval: policy });
    return found;
  };
}
