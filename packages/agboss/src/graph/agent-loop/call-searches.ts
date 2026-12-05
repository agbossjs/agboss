import {
  RagCallMode,
  type RagCallBody,
  type RagSearchReport,
} from "../../flow/runtime/rag-calls.js";

/**
 * The searches of knowledge bases one tool call makes (#887): the call's frame reports each, the loop
 * keeps them with the call's record until its move is collected.
 */
export interface CallSearches {
  readonly searches: readonly RagCallBody[];
  readonly report: (search: RagSearchReport) => void;
}

/** A collector for the call `callId` of `agent`'s visit. */
export function callSearchesOf(agent: string, callId: string): CallSearches {
  const searches: RagCallBody[] = [];
  return {
    searches,
    report: (search) => {
      searches.push({ ...search, mode: RagCallMode.Tool, agent, callId });
    },
  };
}
