import type { Class, Token } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import type { AgentOptions } from "../flow/decorators/agent.js";
import { agentOptionsOf } from "./agent-workflow.js";

/** The `deps` a component's decorator recorded; none for a class that records none. */
const depsOf = (component: Class): readonly Token[] => {
  const meta: object | undefined = componentOf(component)?.meta;
  const deps: unknown = meta !== undefined && "deps" in meta ? meta.deps : undefined;
  return Array.isArray(deps) ? (deps as readonly Token[]) : [];
};

const isService = (value: unknown): value is Class =>
  typeof value === "function" && componentOf(value)?.kind === "injectable";

/** The components an agent declares that may take services through their `deps`. */
const componentsOf = (options: AgentOptions): readonly Class[] => [
  ...(options.tools ?? []),
  ...(options.judges ?? []),
  ...(options.guardrails ?? []),
  ...(options.rag ?? []),
  ...(options.toolInterceptors ?? []),
  ...(options.piiPolicies ?? []),
  ...(options.memory === undefined ? [] : [options.memory]),
];

/**
 * The `@Injectable` services an agent's own components reach through their `deps` — its tools,
 * judges, guardrails, knowledge bases, interceptors and memory, and the services of those services.
 * A workflow-free test lists them for the application, so `mockService(OrderBook)` finds the one
 * its tool uses; a service nothing of the agent reaches is listed in `components`.
 */
export function agentServicesOf(agent: Class): readonly Class[] {
  const found = new Set<Class>();
  const queue = [...componentsOf(agentOptionsOf(agent))];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const fresh = depsOf(next).filter((dep): dep is Class => isService(dep) && !found.has(dep));
    for (const dep of fresh) found.add(dep);
    queue.push(...fresh);
  }
  return [...found];
}
