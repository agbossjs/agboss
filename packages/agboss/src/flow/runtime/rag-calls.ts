import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import type { RagSearchResultDto } from "../../rag/dto.js";
import type { RagSearchIdentity } from "../../rag/search-identity.js";
import type { RagSource } from "../../rag/rag-source.js";

/**
 * The retrievals of an execution (#887): one record per search of a `@Rag` an agent's visit made, in
 * the order they ran — the passages it found, what it asked, which turn of the thread it was. A
 * judge's `input.retrievals` holds them (what the answer may rely on: groundedness, a prompt
 * injected into a passage), `result.retrievals` and each child's `retrievals` too; real values, like
 * `toolCalls`.
 */

/** How the agent's visit reached a knowledge base. */
export enum RagCallMode {
  /** Retrieved before the agent's first model call (`@Agent({ rag: [...] })`), for the task. */
  Context = "context",
  /** A tool of the agent searched it (`deps: [MyRag]`), the model asking. */
  Tool = "tool",
}

/** One search of a knowledge base, as plain data. */
export interface RagCallRecord {
  /** The `@Rag`'s `name`. */
  readonly rag: string;
  /** What was searched for: the task (`RagCallMode.Context`) or the tool's query. */
  readonly query: string;
  /** The passages the search gave the agent, best first, each with its `id` when its source has one. */
  readonly results: readonly RagSearchResultDto[];
  readonly mode: RagCallMode;
  /** The agent whose visit made the search. */
  readonly agent: string;
  /** The tool call that searched (`RagCallMode.Tool`); `undefined` for a context retrieval. */
  readonly callId?: string;
  /**
   * The turn of the thread it ran in, from 0: the index of the current turn relative to the
   * `history[]` window the judge or the agent is handed (`history.length` for a live run; turns
   * the memory window dropped do not count). Searches of earlier turns are kept in a run's trace
   * and in the execution history, not in the thread's turn records.
   */
  readonly turnIndex: number;
  /** How the knowledge base retrieved (#1551): present when its `@Rag` declares a retrieval. */
  readonly retrievalMode?: "lexical" | "dense" | "hybrid";
  /** The fusion of a hybrid retrieval (#1551). */
  readonly fusion?: "rrf" | "weighted";
  /**
   * What it asked besides the query: `topK`, scope, and its filter and custom scope id as keyed digests, never in clear
   * text. Absent in a record of 0.1.3, `"not-comparable"` where no digest can stand for it: a replay (`agboss eval
   * shadow-replay`, a fork) answers from no such record.
   */
  readonly search?: RagSearchIdentity;
}

/** A search as a tool call's end keeps it: the turn is the loop's to give, when the move is collected. */
export type RagCallBody = Omit<RagCallRecord, "turnIndex">;

/** What a search reports before the loop adds where it ran. */
export interface RagSearchReport {
  readonly rag: string;
  readonly query: string;
  readonly results: readonly RagSearchResultDto[];
  /** How the knowledge base retrieved (#1551), when its `@Rag` declares a retrieval. */
  readonly retrievalMode?: "lexical" | "dense" | "hybrid";
  readonly fusion?: "rrf" | "weighted";
  /** What it asked besides the query. */
  readonly search?: RagSearchIdentity;
}

/** An execution's own retrievals and its children's, nested (a result, a record, a child's record). */
export interface RetrievalTree {
  readonly retrievals: readonly RagCallRecord[];
  readonly children: readonly RetrievalTree[];
}

/**
 * Every search of an execution and of the child executions under it, the execution's own first, each
 * child's after in the order the children ended: what a judge reads of a whole workflow tree.
 */
export function retrievalsOfTree(tree: RetrievalTree): readonly RagCallRecord[] {
  return [...tree.retrievals, ...tree.children.flatMap(retrievalsOfTree)];
}

/**
 * The searches of one knowledge base in a list of retrievals, in the order they ran:
 * `ragCallsOf(Handbook, input.retrievals).flatMap((call) => call.results)`.
 */
export function ragCallsOf(
  rag: Class<RagSource>,
  retrievals: readonly RagCallRecord[],
): readonly RagCallRecord[] {
  const name = nameOf(rag);
  return retrievals.filter((call) => call.rag === name);
}
