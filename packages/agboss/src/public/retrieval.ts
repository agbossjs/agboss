/**
 * What a judge and a result read of the knowledge bases and the thread (#887): the searches an agent's
 * visit made, and the turns of the thread before it.
 */
export {
  ragCallsOf,
  retrievalsOfTree,
  RagCallMode,
  type RagCallRecord,
  type RetrievalTree,
} from "../flow/runtime/rag-calls.js";
export type { HistoryTurn } from "../flow/runtime/history.js";
// a search's passages are `RagSearchResultDto`s: the record names the type, so the root entry does too
export type { RagSearchIdentity } from "../rag/search-identity.js";
export type { RagSearchResultDto } from "../rag/dto.js";
