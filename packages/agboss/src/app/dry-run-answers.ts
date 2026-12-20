import { isWriting, type ServiceEffectClass } from "../components/service-effect.js";
import { componentOf } from "../components/metadata.js";
import type { DtoClass } from "../dto/types.js";
import { validate } from "../dto/schema.js";
import { synthesizedOutput } from "./dry-run-dto.js";
import { synthesizedFromJsonSchema } from "./dry-run-json-schema.js";
import {
  currentDryRunScope,
  currentStep,
  mockedValue,
  mockOf,
  type DryRunScope,
} from "./dry-run-scope.js";
import { refuseSeam } from "./dry-run-registry.js";
import type { SimulatedEffect } from "./simulate-types.js";

/**
 * What a dry run answers an MCP facade tool and a typed A2A call with when no mock does (#1708, ADR-0046): a value made
 * from the tool's `outputSchema` or the contract's output DTO — nothing is ever sent.
 */

/** What a facade tool is answered from in a dry run (#1708): what the server listed of the tool, and the facade's own check of a result. */
export interface McpDryRunTool {
  /** The tool as the server's `tools/list` gave it: its `outputSchema` (JSON Schema) and `annotations.readOnlyHint`. */
  readonly listed:
    | {
        readonly outputSchema?: unknown;
        readonly annotations?: { readonly readOnlyHint?: boolean };
      }
    | undefined;
  /** The facade's output of a result's structured content, through the very check a live result goes through; throws when it does not fit. */
  readonly check: (structuredContent: unknown) => unknown;
}

/** The label a server's `readOnlyHint` gives a faked call. */
function effectOfHint(hint: boolean | undefined): SimulatedEffect {
  if (hint === undefined) return "unknown";
  return hint ? "read" : "write";
}

/** The facade's output made from the tool's `outputSchema`, or the refusal that says why it cannot be (#1708). */
function synthesizedToolOutput(run: DryRunScope, tool: McpDryRunTool, hint: string): unknown {
  const schema = tool.listed?.outputSchema;
  if (schema === undefined)
    return refuseSeam(
      "mcp.call",
      `this tool declares no outputSchema, so a dry run cannot synthesize its answer; add a mock: ${hint}`,
    );
  const made = synthesizedFromJsonSchema(schema, run.clockNow());
  if ("keyword" in made)
    return refuseSeam(
      "mcp.call",
      `a dry run cannot synthesize this tool's answer from its outputSchema ("${made.keyword}"); add a mock: ${hint}`,
    );
  try {
    return tool.check(made.value);
  } catch {
    return refuseSeam(
      "mcp.call",
      `the answer a dry run synthesized from this tool's outputSchema does not fit the facade's output; add a mock: ${hint}`,
    );
  }
}

/**
 * An MCP facade tool called in a dry run: the caller's `mocks.mcp["<server>__<tool>"]` answers; else (#1708)
 * a value made from the tool's `outputSchema` — deterministic, checked by the facade's own output check — answers,
 * read or write (a facade says nothing of reading or writing: nothing is ever called, `tools/call` included);
 * a tool with no `outputSchema`, a schema the generator cannot meet and `onUnstubbedWrite: "fail"` are refused
 * (`SimulationError.Refused`). `undefined` outside a dry run.
 */
export async function dryRunMcp(
  key: string,
  input: unknown,
  tool?: McpDryRunTool,
): Promise<{ readonly value: unknown } | undefined> {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  const mock = mockOf(run.options.mocks.mcp, key);
  const hint = `answer it with mocks.mcp["${key}"]`;
  const facts = () => ({
    kind: "mcp" as const,
    component: currentStep().nodeId,
    seamName: key,
    input,
    hasOutput: true,
  });
  if (mock !== undefined) {
    const output = await mockedValue(mock.mock, input);
    run.record({ ...facts(), output, resolution: "mock" });
    return { value: output };
  }
  if (tool === undefined || run.options.onUnstubbedWrite === "fail")
    return refuseSeam("mcp.call", hint);
  const output = synthesizedToolOutput(run, tool, hint);
  run.record({
    ...facts(),
    output,
    resolution: "schema-synthesized",
    effect: effectOfHint(tool.listed?.annotations?.readOnlyHint),
  });
  return { value: output };
}

/**
 * An A2A peer's typed answer made from its contract's output DTO (#1708): the same value for the same peer, checked
 * by `validate(output, …)` — what a real answer goes through — and listed with `effect: "unknown"` (nothing says
 * what the peer would do). A value that does not fit refuses the run.
 */
export function synthesizedPeer(
  run: DryRunScope,
  peer: { readonly name: string; readonly output: DtoClass },
  input: unknown,
  seamName: string | undefined,
): unknown {
  let value: unknown;
  try {
    value = validate(peer.output, synthesizedOutput(peer.output, peer.name));
  } catch {
    return refuseSeam(
      "a2a.call",
      `the answer a dry run synthesized from this agent's contract.output does not fit it; answer it with mocks.a2a["${peer.name}"]`,
    );
  }
  run.record({
    kind: "a2a",
    component: currentStep().nodeId,
    seamName: seamName ?? peer.name,
    input,
    output: value,
    hasOutput: true,
    resolution: "schema-synthesized",
    effect: "unknown",
  });
  return value;
}

/**
 * A typed `A2AClient.execute` of a peer that can write, in a dry run (#1708): `mocks.a2a["<agent>"]`, else a value of
 * the contract's output; nothing is sent. `undefined` outside a dry run, for a peer that only reads (it goes on, live)
 * and under `onUnstubbedWrite: "fail"` (the call is refused where it reaches the wire).
 */
export async function dryRunPeer(
  client: object,
  output: DtoClass,
  input: unknown,
): Promise<{ readonly value: unknown } | undefined> {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  const { name, effect } = peerOf(client);
  if (!isWriting(effect)) return undefined;
  const mock = mockOf(run.options.mocks.a2a, name);
  if (mock !== undefined) {
    const value = await mockedValue(mock.mock, input);
    run.record({
      kind: "a2a",
      component: currentStep().nodeId,
      seamName: name,
      input,
      output: value,
      hasOutput: true,
      resolution: "mock",
    });
    return { value };
  }
  if (run.options.onUnstubbedWrite === "fail") return undefined;
  return { value: synthesizedPeer(run, { name, output }, input, undefined) };
}

/** An A2A agent's name and the effect its class declares: what it says, else `writes-external`. */
export function peerOf(client: object): {
  readonly name: string;
  readonly effect: ServiceEffectClass;
} {
  // a client instance, or its class (`checkedCall` is given the class)
  const cls = typeof client === "function" ? client : client.constructor;
  const meta = componentOf(cls);
  return meta?.kind === "a2a-agent"
    ? { name: meta.meta.name, effect: meta.meta.effect ?? "writes-external" }
    : { name: cls.name, effect: "writes-external" };
}
