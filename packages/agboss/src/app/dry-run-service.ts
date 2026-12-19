import { tokenName, type Class, type Token } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { isWriting, type ServiceEffectClass } from "../components/service-effect.js";
import {
  currentDryRunScope,
  currentStep,
  DryRunInterceptedSignal,
  mockedValue,
  mockOf,
  unstubbedWrite,
  type DryRunScope,
  type EffectFacts,
} from "./dry-run-scope.js";
import { liveSeam, refuseSeam } from "./dry-run-registry.js";
import type { GuardedCall } from "./effect-guard.js";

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
    component: currentStep().nodeId,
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
  const found = call.mockKeys.flatMap((key) => {
    const mock = mockOf(table, key);
    return mock === undefined ? [] : [{ key, mock }];
  })[0];
  const facts = factsOf(call, found?.key, input);
  const mock = found?.mock;
  // an unanswered write throws at the call, not in a promise nobody may read
  if (mock === undefined) return unanswered(run, facts);
  return mockedValue(mock.mock, input).then((output) => {
    run.record({ ...facts, resolution: "mock", output, hasOutput: true });
    return output;
  });
}

/**
 * What a dry run does at a writing service call the guard let through (self-fenced writers and the body of an
 * `"at-least-once"` step included): the service is never called. `undefined` only for a read or outside a dry run:
 * a writing call in a dry run is answered or unwinds its step, never made.
 */
export function dryRunWrite(
  call: GuardedCall,
  service: Class,
  property: string | symbol,
  args: readonly unknown[],
): Promise<unknown> | undefined {
  const run = currentDryRunScope();
  if (run === undefined || !isWriting(call.effect)) return undefined;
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
  if (mock === undefined) return refuseSeam("mcp.call", `answer it with mocks.mcp["${key}"]`);
  const output = await mockedValue(mock.mock, input);
  run.record({
    kind: "mcp",
    component: currentStep().nodeId,
    seamName: key,
    input,
    output,
    hasOutput: true,
    resolution: "mock",
  });
  return { value: output };
}

/** An A2A agent's name and the effect its class declares: what it says, else `writes-external`. */
function peerOf(client: object): { readonly name: string; readonly effect: ServiceEffectClass } {
  const meta = componentOf(client.constructor);
  return meta?.kind === "a2a-agent"
    ? { name: meta.meta.name, effect: meta.meta.effect ?? "writes-external" }
    : { name: client.constructor.name, effect: "writes-external" };
}

/** A call to a peer that can write, reaching the wire in a dry run: refused, nothing is sent. */
export function refuseWritingPeer(client: object): void {
  const { name, effect } = peerOf(client);
  if (isWriting(effect)) liveSeam("service.write", `answer it with mocks.a2a["${name}"]`);
}

/** The folder of the framework's own source: a service declared inside it is the framework's. */
const FRAMEWORK = new URL("../", import.meta.url).pathname;

/** Whether `token` is a project's `@Injectable` that says nothing of its effect (`[effect.service-undeclared]` forbids it). */
function isUndeclaredService(token: Token): boolean {
  const meta = componentOf(token);
  if (meta?.kind !== "injectable" || meta.meta.effect !== undefined) return false;
  const source = meta.meta.source;
  return source !== undefined && !source.startsWith(FRAMEWORK);
}

/** The tokens a class lists in `deps`: a component's, a node's. (Not `a2a-effect-reach`'s: that module needs this one loaded first.) */
function depsOf(token: Token): readonly Token[] {
  const declared = declarationOf(token)?.options ?? componentOf(token)?.meta;
  const deps: unknown = declared !== undefined && "deps" in declared ? declared.deps : undefined;
  // Stryker disable next-line ArrayDeclaration: equivalent: a token the text names reaches no service either
  return Array.isArray(deps) ? (deps as readonly Token[]) : [];
}

/** The name of the first project service `token` reaches through `deps` that says nothing of its effect; none: `undefined`. */
function undeclaredReachedBy(token: Token, seen = new Set<Token>()): string | undefined {
  if (seen.has(token)) return undefined;
  seen.add(token);
  if (isUndeclaredService(token)) return tokenName(token);
  for (const dep of depsOf(token)) {
    const found = undeclaredReachedBy(dep, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * A dry run never runs a step that reaches a project service saying nothing of its effect (#1620):
 * nothing says it does not write, so `SimulationError.Refused` stops the run before the step does anything.
 */
export function refuseUndeclaredServices(component: Class): void {
  const service = undeclaredReachedBy(component);
  if (service !== undefined) refuseSeam("service.undeclared", declareEffectOf(service));
}

/** What to do about a service that says nothing of its effect: say it. */
const declareEffectOf = (service: string): string =>
  `${service} says nothing of its effect: declare it, @Injectable({ effect: "reads" | "writes-db" | "writes-external" | "writes-idempotent" })`;

/** What an instance carries once its methods refuse a call in a dry run (by the instance, whatever copy of this module did it). */
const WRAPPED = Symbol.for("agboss.dryRun.refusing");

/** The names of the methods of `instance`, own or inherited from a class (not `Object`'s), but its constructor. */
function methodNamesOf(instance: object): string[] {
  const names = new Set<string>();
  for (
    let level: object | null = instance;
    level !== null && level !== Object.prototype;
    level = Object.getPrototypeOf(level) as object | null
  )
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(level)))
      if (name !== "constructor" && typeof descriptor.value === "function") names.add(name);
  return [...names];
}

/** What each function's refusing stand-in is, so a method read twice is one function. */
const standIns = new WeakMap<object, object>();

/**
 * `original` behind a refusal in a dry run: a proxy of it, so whatever it carries (a spy's state) is still there.
 * A test double (`mockService`, `vi.fn`) is the test's own and is left as it is.
 */
function refusing(original: (...args: unknown[]) => unknown, service: string): object {
  if (Reflect.get(original, "_isMockFunction") === true) return original;
  const known = standIns.get(original);
  if (known !== undefined) return known;
  const made = new Proxy(original, {
    apply(target, thisArg: unknown, args: unknown[]): unknown {
      if (currentDryRunScope() !== undefined)
        refuseSeam("service.undeclared", declareEffectOf(service));
      return Reflect.apply<unknown, unknown[], unknown>(target, thisArg, args);
    },
  });
  standIns.set(original, made);
  return made;
}

/**
 * The service a project class is given when it says nothing of its effect (#1620, ADR-0046, the backstop of
 * `refuseUndeclaredServices`): each of its methods refuses its call in a dry run — `SimulationError.Refused`,
 * nothing called — whoever reached the service (a factory, a dynamic resolution). The instance itself is
 * returned and nothing is copied: a method of the class is read from the class at each use (a spy on the
 * prototype is honoured), so outside a dry run nothing is different.
 */
export function refusedUnderDryRun<T>(instance: T): T {
  // by the instance's own class: a value or a factory is provided under a token that says nothing; a primitive's is `Number`, `String`, …
  const own = instance as object;
  if (
    !isUndeclaredService((Object(instance) as { constructor: Class }).constructor) ||
    Object.hasOwn(own, WRAPPED)
  )
    return instance;
  Object.defineProperty(own, WRAPPED, { value: true });
  const service = own.constructor.name;
  for (const name of methodNamesOf(own)) {
    if (Object.hasOwn(own, name)) {
      Object.defineProperty(own, name, {
        value: refusing(Reflect.get(own, name) as (...args: unknown[]) => unknown, service),
      });
      continue;
    }
    Object.defineProperty(own, name, {
      configurable: true,
      enumerable: false,
      get: () =>
        refusing(
          Reflect.get(Object.getPrototypeOf(own) as object, name, own) as (
            ...args: unknown[]
          ) => unknown,
          service,
        ),
      set: (value: unknown) => {
        Object.defineProperty(own, name, {
          value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      },
    });
  }
  return instance;
}
