/** A tool of a described workflow: a local one, or one of an MCP server. */
export interface DescribedTool {
  readonly name: string;
  readonly description: string;
  readonly kind: "local" | "mcp";
  /** The MCP server it belongs to (`kind: "mcp"`). */
  readonly server?: string;
  /** The pause target it waits on (a `@ToolApproval`'s name). */
  readonly approval?: string;
  /** The sibling tools its model should prefer, each with when (#1527). */
  readonly preferInstead?: readonly DescribedToolLink[];
  /** Its own words per top-level input field (#1527). */
  readonly parameterPrompts?: Readonly<Record<string, string>>;
}

/** A `preferInstead` link of a described tool (#1527): the sibling's name and when to prefer it. */
export interface DescribedToolLink {
  readonly tool: string;
  readonly when: string;
}

/** A router of a described workflow. */
export interface DescribedRouter {
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly maxVisits?: number;
}

/** An agent of a described workflow. */
export interface DescribedAgent {
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly tools: readonly string[];
  /** The names of its knowledge bases. */
  readonly rag: readonly string[];
}
