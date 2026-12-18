import type { Class } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { isWriting, type ServiceEffectClass } from "../components/service-effect.js";
import { currentFrame } from "../flow/context/frame.js";
import {
  currentDryRunScope,
  DryRunInterceptedSignal,
  mockedValue,
  mockOf,
  unstubbedWrite,
  type DryRunScope,
  type EffectFacts,
} from "./dry-run-scope.js";
import { liveSeam, refuseSeam } from "./dry-run-registry.js";
import { isGuardEnforced, type GuardedCall } from "./effect-guard.js";

/**
 * A writing service called in a dry run (#1620, ADR-0046), where nothing around the call protects
 * it: never called. An MCP tool or A2A agent the caller mocked answers with the mock; every other
 * (and an unmocked one) unwinds its step, which answers with a value of its own output DTO.
 */

/** What a dry run keys a mock of a call by: an MCP tool `<server>__<tool>`, an A2A agent `<agent>[.<operation>]`. */
export interface MockTarget {
  readonly mockKeys: readonly string[];
  readonly kind: "mcp" | "a2a" | undefined;
}

/** The mock target of a call of `property` on the service of `cls`. */
function mockTargetOf(cls: Class, property: string | symbol, args: readonly unknown[]): MockTarget {
  const meta = componentOf(cls);
  if (meta?.kind === "mcp-server")
    return { kind: "mcp", mockKeys: [`${meta.meta.name}__${String(args[0])}`] };
  if (meta?.kind === "a2a-agent")
    return { kind: "a2a", mockKeys: [`${meta.meta.name}.${String(property)}`, meta.meta.name] };
  return { kind: undefined, mockKeys: [] };
}

/** The facts of a write call, before it is answered. */
function factsOf(call: GuardedCall & MockTarget, key: string | undefined, input: unknown) {
  return {
    kind: call.kind ?? ("tool" as const),
    component: currentFrame()?.step.nodeId ?? call.service,
    seamName: key ?? call.mockKeys[0] ?? call.port ?? call.service,
    declaredEffect: call.effect,
    input,
  };
}

/** The unanswered write: `SimulationError.UnstubbedWrite` or the signal that unwinds the step. */
function unanswered(run: DryRunScope, facts: Omit<EffectFacts, "resolution">): never {
  const entry = { ...facts, resolution: "schema-synthesized" as const };
  if (run.options.onUnstubbedWrite === "fail") throw unstubbedWrite(entry);
  throw new DryRunInterceptedSignal(run.record(entry));
}

function simulatedService(
  run: DryRunScope,
  call: GuardedCall & MockTarget,
  input: unknown,
): Promise<unknown> {
  const table = call.kind === "mcp" ? run.options.mocks.mcp : run.options.mocks.a2a;
  const key = call.mockKeys.find((one) => mockOf(table, one) !== undefined);
  const facts = factsOf(call, key, input);
  const mock = key === undefined ? undefined : mockOf(table, key);
  // an unanswered write throws at the call, not in a promise nobody may read
  if (mock === undefined) return unanswered(run, facts);
  return mockedValue(mock.mock, input).then((output) => {
    run.record({ ...facts, resolution: "mock", output, hasOutput: true });
    return output;
  });
}

/**
 * What a dry run does at a writing service called where the guard does not refuse it (the body of an
 * `"at-least-once"` step): the service is never called. `undefined`: not a dry run's to answer, the call goes on.
 */
export function dryRunWrite(
  call: GuardedCall,
  service: Class,
  property: string | symbol,
  args: readonly unknown[],
): Promise<unknown> | undefined {
  const run = currentDryRunScope();
  if (run === undefined || !isWriting(call.effect) || call.selfFenced === true) return undefined;
  if (isGuardEnforced()) return undefined;
  return simulatedService(run, { ...call, ...mockTargetOf(service, property, args) }, args);
}

/**
 * An MCP facade tool called in a dry run: the caller's `mocks.mcp["<server>__<tool>"]` answers; with
 * none the run is refused (`SimulationError.Refused`) — a facade says nothing of reading or writing, and
 * nothing may reach a server it cannot tell. `undefined` outside a dry run.
 */
export async function dryRunMcp(
  key: string,
  input: unknown,
): Promise<{ readonly value: unknown } | undefined> {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  const mock = mockOf(run.options.mocks.mcp, key);
  if (mock === undefined) return refuseSeam("mcp.call");
  const output = await mockedValue(mock.mock, input);
  run.record({
    kind: "mcp",
    component: currentFrame()?.step.nodeId ?? key,
    seamName: key,
    input,
    output,
    hasOutput: true,
    resolution: "mock",
  });
  return { value: output };
}

/** The effect an A2A agent's class declares: what it says, else `writes-external`. */
function peerEffectOf(client: object): ServiceEffectClass {
  const meta = componentOf(client.constructor);
  return meta?.kind === "a2a-agent" ? (meta.meta.effect ?? "writes-external") : "writes-external";
}

/** A call to a peer that can write, reaching the wire in a dry run: refused, nothing is sent. */
export function refuseWritingPeer(client: object): void {
  if (currentDryRunScope() !== undefined && isWriting(peerEffectOf(client)))
    liveSeam("service.write");
}
