import { SnapshotKind } from "../../manifest/manifest-types.js";
import { snapshotKindOf } from "../../manifest/manifest-profile.js";
import type { UnpinnedDependency, UnpinnedKind } from "./drift-types.js";

/** What a live run reaches that a recording does not stand in for. */
export type LiveBoundaryKind = Extract<
  UnpinnedKind,
  "live-tool" | "live-mcp" | "live-a2a" | "live-action" | "live-channel"
>;

/** What is known of a run's dependencies, as plain facts: where each comes from is the caller's. */
export interface DependencyFacts {
  /** The agents' and routers' models; a judge's are not here. */
  readonly models?: readonly {
    readonly component: string;
    readonly model: string;
    readonly modelSnapshot?: string | undefined;
  }[];
  /** The knowledge bases with whether they declare a `version` or a `fingerprint()` (decision 34). */
  readonly rags?: readonly { readonly name: string; readonly isPinned: boolean }[];
  /** The tools, MCP servers, A2A agents, outbound actions and channels a `ToolEvalMode.Live` run reaches. */
  readonly liveBoundaries?: readonly { readonly kind: LiveBoundaryKind; readonly name: string }[];
}

const LIVE_DETAIL: Readonly<Record<LiveBoundaryKind, string>> = {
  "live-tool": "a tool that runs for real: no cassette, mock or sandbox answers for it",
  "live-mcp": "an MCP server that is called for real: no cassette, mock or sandbox answers for it",
  "live-a2a": "an A2A agent that is called for real: no cassette, mock or sandbox answers for it",
  "live-action":
    "an outbound action that runs for real: no cassette, mock or sandbox answers for it",
  "live-channel": "a channel that sends for real: no cassette, mock or sandbox answers for it",
};

/**
 * Every dependency a regression may be blamed on besides the provider (#866 AC3, decision 126): a model named by an
 * alias, a knowledge base with no version, a live boundary. Listed beside every drift finding as an alternative
 * explanation, in that order, each once.
 */
export function unpinnedDependenciesOf(facts: DependencyFacts): readonly UnpinnedDependency[] {
  const found: UnpinnedDependency[] = [
    ...(facts.models ?? [])
      .filter(
        (use) => snapshotKindOf(use.model, use.modelSnapshot) === SnapshotKind.UnversionedAlias,
      )
      .map((use): UnpinnedDependency => ({
        kind: "model-alias",
        name: use.component,
        detail: `${use.model} is an alias with no snapshot: the provider can change what it names`,
      })),
    ...(facts.rags ?? [])
      .filter((one) => !one.isPinned)
      .map((one): UnpinnedDependency => ({
        kind: "rag",
        name: one.name,
        detail: "a knowledge base with no version and no fingerprint(): its content can change",
      })),
    ...(facts.liveBoundaries ?? []).map((one): UnpinnedDependency => ({
      kind: one.kind,
      name: one.name,
      detail: LIVE_DETAIL[one.kind],
    })),
  ];
  const seen = new Set<string>();
  return found.filter((one) => {
    const key = JSON.stringify([one.kind, one.name]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
