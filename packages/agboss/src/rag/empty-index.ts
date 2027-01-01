import { StepError } from "../core/error-families/step-errors.js";
import { retrievalRecordsOf } from "./retrieval-spend.js";
import { RagScope, type RagEmptyOptions, type RagRetrieval, type RagScopeKey } from "./types.js";

/**
 * "Never loaded" told apart from "no match" (loaded on the first search that finds nothing): a knowledge base whose
 * index holds no documents for the scope fails the step under `EmptyIndexPolicy.FailStep`, where an agent would answer
 * without the documents it was given. An index with documents that do not match answers nothing, as before.
 */

/** The knowledge base a search read, and what says whether its index holds nothing. */
export interface SearchedIndex {
  readonly rag: string;
  /** Whether its source builds its index itself: `agboss rag index` is then what loads the documents. */
  readonly hasIndex: boolean;
  readonly isEmpty: (options: RagEmptyOptions) => Promise<boolean>;
}

/** What `agboss rag index` needs to be told of a scope, by its kind: placeholders, never the ids. */
const SCOPE_OPTIONS: Readonly<Record<RagScope, string>> = {
  [RagScope.Shared]: "",
  [RagScope.Tenant]: " --tenant <id>",
  [RagScope.Owner]: " --tenant <id> --scope <id>",
  [RagScope.Custom]: " --tenant <id> --scope <id>",
};

/** Throws `StepError.RagIndexEmpty`, with what the search spent, when the index `found` came from holds nothing for the scope. */
export async function assertIndexLoaded(
  { rag, hasIndex, isEmpty }: SearchedIndex,
  found: RagRetrieval,
  asked: RagScopeKey & {
    readonly signal: AbortSignal;
    readonly retrieval?: RagEmptyOptions["retrieval"] | undefined;
  },
): Promise<void> {
  const { tenantId, scopeId, scope = RagScope.Shared, signal, retrieval } = asked;
  signal.throwIfAborted();
  const isLoaded = !(await isEmpty({
    signal,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(asked.scope === undefined ? {} : { scope }),
    ...(retrieval === undefined ? {} : { retrieval }),
  }));
  if (isLoaded) return;
  throw new StepError.RagIndexEmpty({
    rag,
    scope,
    ...(hasIndex ? { command: `agboss rag index --rag ${rag}${SCOPE_OPTIONS[scope]}` } : {}),
    usage: retrievalRecordsOf(rag, found),
  });
}
