import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import type { EvalGiven } from "../suite/node-case.js";
import type { TestModule } from "../../testing/test-module.js";
import { toolClassesOf } from "./node-boundaries.js";

/**
 * The boundaries of an isolated node run (#862): what the node's mocks are scripted with from the
 * case's `given`, and — in `ToolEvalMode.Mock` — the tools and knowledge bases nothing answers for,
 * which fail the run when called instead of running for real.
 */

/** The mocks of a node, as `testAgent` and `testModule` both give them. */
export type NodeMocks = Pick<
  TestModule,
  "mockTool" | "mockMcp" | "mockRag" | "mockA2A" | "get" | "ready"
>;

/** The classes of the node's own declaration that reach outside. */
export interface NodeBoundaries {
  readonly tools?: readonly Class[];
  readonly rag?: readonly Class[];
}

function scriptTools(node: NodeMocks, given: EvalGiven, answered: Set<Class>): void {
  for (const { tool, returns } of given.tools ?? []) {
    node.mockTool(tool).thenReturn(...returns);
    answered.add(tool);
  }
}

function scriptMcp(node: NodeMocks, given: EvalGiven): void {
  for (const { server, tool, returns } of given.mcp ?? []) {
    const queue = [...returns];
    node
      .mockMcp(server as never)
      .thenReturn({ [tool]: () => Promise.resolve(queue.shift()) } as never);
  }
}

function scriptRag(node: NodeMocks, given: EvalGiven, answered: Set<Class>): void {
  for (const { rag, returns } of given.rag ?? []) {
    node.mockRag(rag).thenReturn(...returns);
    answered.add(rag);
  }
}

/** Scripts the node's boundaries from `given`; the classes it answered for. */
export function scriptGiven(node: NodeMocks, given: EvalGiven | undefined): ReadonlySet<Class> {
  const answered = new Set<Class>();
  if (given === undefined) return answered;
  scriptTools(node, given, answered);
  scriptMcp(node, given);
  scriptRag(node, given, answered);
  for (const { agent, returns } of given.a2a ?? []) node.mockA2A(agent).thenReturn(...returns);
  return answered;
}

/** In Mock mode a tool nothing answers for fails when called (recorded in `unstubbed`), a knowledge base reads nothing. */
export async function blockUnanswered(
  node: NodeMocks,
  own: NodeBoundaries,
  answered: ReadonlySet<Class>,
  unstubbed: string[],
): Promise<void> {
  await node.ready();
  for (const tool of toolClassesOf(own.tools)) {
    if (answered.has(tool)) continue;
    const instance = node.get(tool) as { execute: (input: unknown) => unknown };
    instance.execute = () => {
      unstubbed.push(nameOf(tool));
      return Promise.reject(new Error("eval.boundary-unstubbed"));
    };
  }
  for (const rag of own.rag ?? []) if (!answered.has(rag)) node.mockRag(rag);
}
