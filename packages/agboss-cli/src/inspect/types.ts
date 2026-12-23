import type { ScopeSlot } from "./scope.js";

/** The slices `agboss inspect` prints (#1625): one target, never the whole application. */

export type InspectScopeSlot = ScopeSlot;

export interface InspectEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly writes: readonly string[];
}

export interface InspectPlacement {
  readonly workflow: string;
  readonly incomingEdges: readonly InspectEdge[];
  readonly outgoingEdges: readonly InspectEdge[];
  readonly onError?: {
    readonly at: string;
    readonly error: string;
    readonly by: string;
    readonly kind: string;
  };
  readonly incomingScope: readonly InspectScopeSlot[];
  readonly writesScope: readonly string[];
  /** A tool: the agents of the workflow that list it. */
  readonly usedBy?: readonly string[];
}

export interface InspectEvals {
  readonly suites: readonly {
    readonly suite: string;
    readonly file: string;
    readonly cases: readonly string[];
  }[];
  readonly intents: readonly string[];
}

export interface InspectCassette {
  readonly file: string;
  readonly interactions: number;
  readonly stale: boolean;
}

export interface InspectComponentSlice {
  readonly kind: "component";
  readonly name: string;
  readonly className: string;
  readonly componentKind: string;
  readonly file: string;
  readonly line: number;
  readonly placements: readonly InspectPlacement[];
  readonly hashes: { readonly promptHash?: string; readonly schemaHash?: string };
  readonly io?: { readonly input?: unknown; readonly output?: unknown };
  readonly effect?: unknown;
  readonly bounds: Readonly<Record<string, unknown>>;
  readonly tests: { readonly status: string; readonly files: readonly string[] };
  readonly evals: InspectEvals;
  readonly cassettes: readonly InspectCassette[];
}

export interface InspectWorkflowSlice {
  readonly kind: "workflow";
  readonly name: string;
  readonly className: string;
  readonly file: string;
  readonly line: number;
  readonly flow: readonly string[];
  readonly starts: readonly string[];
  readonly finishes: readonly string[];
  readonly nodes: readonly {
    readonly name: string;
    readonly kind: string;
    readonly input?: unknown;
    readonly output?: unknown;
    readonly effect?: string;
  }[];
  readonly limits: unknown;
  readonly tests: { readonly status: string; readonly files: readonly string[] };
  readonly evals: InspectEvals;
  readonly cassettes: readonly InspectCassette[];
}
