import { nameOf } from "../../components/name-of.js";
import { MCP_SEPARATOR } from "../shadow/shadow-calls.js";
import {
  ShadowCassette,
  type ShadowAnswer,
  type ShadowAnswers,
  type ShadowCall,
} from "../shadow/shadow-cassette.js";
import { ShadowBoundary } from "../shadow/shadow-kinds.js";
import type { ShadowTripwire } from "../shadow/shadow-tripwire.js";
import type { EvalGiven } from "../suite/node-case.js";
import type { ToolCassette, ToolCassetteBoundary, ToolCassetteCall } from "./node-boundaries.js";

/**
 * What answers the boundaries of one attempt of a workflow (#884, decision 109.2): the suite's tool cassette, or
 * the case's `given`. Both are read anew by every attempt and fail closed — a call nothing answers is told to the
 * attempt's tripwire, which fails the run however the caller treats the error.
 */

/** The answers of an attempt, and what of them no call took. */
export interface AttemptAnswers extends ShadowAnswers {
  /** Whether anything was written for this name at all. */
  readonly knows: (boundary: ShadowBoundary, name: string) => boolean;
  /** How many answers were taken. */
  readonly taken: () => number;
  /** The names whose answers are left over. */
  readonly left: () => readonly string[];
}

const BOUNDARIES: Readonly<Record<ToolCassetteBoundary, ShadowBoundary>> = {
  tool: ShadowBoundary.Tool,
  mcp: ShadowBoundary.Mcp,
  rag: ShadowBoundary.Rag,
  action: ShadowBoundary.Action,
  a2a: ShadowBoundary.A2A,
  channel: ShadowBoundary.Channel,
};

const keyOf = (boundary: ShadowBoundary, name: string): string => `${boundary}\u0000${name}`;

/** A recorded call: one with no `input` answers any call of its name. */
const callOf = (call: ToolCassetteCall): ShadowCall => ({
  boundary: BOUNDARIES[call.boundary],
  name: call.name,
  hasInput: "input" in call,
  input: call.input,
  answer: { kind: "returns", value: call.output },
});

/**
 * The cassette's answers, matched by boundary, name and canonical input — equal calls in the order recorded, whatever
 * the order the branches of a run make them in. What the suite's other cases recorded is there too, so nothing is left over.
 */
export function cassetteAnswersOf(
  cassette: ToolCassette,
  tripwire: ShadowTripwire,
): AttemptAnswers {
  const calls = cassette.calls.map(callOf);
  const names = new Set(calls.map(({ boundary, name }) => keyOf(boundary, name)));
  const answers = new ShadowCassette(calls, tripwire);
  let taken = 0;
  return {
    // a call's options (a search's scope, a conversation's id) are no part of the file's key
    take: (boundary, name, input) => {
      taken += 1;
      return answers.take(boundary, name, input);
    },
    taken: () => taken,
    knows: (boundary, name) => names.has(keyOf(boundary, name)),
    left: () => [],
  };
}

/** An A2A call is made as `<agent>.<operation>`; `given.a2a` answers the agent, whatever the operation. */
const givenNameOf = (boundary: ShadowBoundary, name: string): string =>
  boundary === ShadowBoundary.A2A ? name.slice(0, name.lastIndexOf(".")) : name;

/** What a case wrote for its boundaries: the component by name, and its answers in order. */
function writtenAnswers(
  given: EvalGiven,
): readonly (readonly [ShadowBoundary, string, readonly unknown[]])[] {
  const { tools = [], mcp = [], rag = [], a2a = [] } = given;
  return [
    ...tools.map(({ tool, returns }) => [ShadowBoundary.Tool, nameOf(tool), returns] as const),
    ...mcp.map(
      ({ server, tool, returns }) =>
        [ShadowBoundary.Mcp, `${nameOf(server)}${MCP_SEPARATOR}${tool}`, returns] as const,
    ),
    ...rag.map((one) => [ShadowBoundary.Rag, nameOf(one.rag), one.returns] as const),
    ...a2a.map(({ agent, returns }) => [ShadowBoundary.A2A, nameOf(agent), returns] as const),
  ];
}

/** The case's `given`, one queue per component: each call of it takes the next answer, whatever it is called with. */
export function givenAnswersOf(
  given: EvalGiven | undefined,
  tripwire: ShadowTripwire,
): AttemptAnswers {
  const queues = new Map<string, { readonly name: string; readonly returns: unknown[] }>();
  for (const [boundary, name, returns] of writtenAnswers(given ?? {})) {
    const known = queues.get(keyOf(boundary, name));
    if (known === undefined) queues.set(keyOf(boundary, name), { name, returns: [...returns] });
    else known.returns.push(...returns);
  }
  let taken = 0;
  const queueOf = (boundary: ShadowBoundary, name: string) =>
    queues.get(keyOf(boundary, givenNameOf(boundary, name)));
  return {
    take: (boundary, name): ShadowAnswer => {
      const queue = queueOf(boundary, name);
      if (queue === undefined || queue.returns.length === 0)
        throw tripwire.trip({ boundary, name });
      taken += 1;
      return { kind: "returns", value: queue.returns.shift() };
    },
    taken: () => taken,
    knows: (boundary, name) => queueOf(boundary, name) !== undefined,
    left: () =>
      [...queues.values()].filter(({ returns }) => returns.length > 0).map(({ name }) => name),
  };
}

/** No answers: a boundary asked for one is a leak (a `Sandbox` attempt freezes none but its MCP servers). */
export const noAnswersOf = (tripwire: ShadowTripwire): AttemptAnswers => ({
  take: (boundary, name) => {
    throw tripwire.trip({ boundary, name });
  },
  knows: () => false,
  taken: () => 0,
  left: () => [],
});
