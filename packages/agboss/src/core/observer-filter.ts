import type { Class } from "../components/injection.js";
import { nameOf } from "../components/name-of.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { AgentRetryEvent } from "./observability.js";
import { observerOf, type ExecutionObserver } from "./observer-hooks.js";

/** Which events an application's observer is told of: what its `@Observer` options ask for. */

/** What an `@Observer({ workflows, agents })` lets through, as names; `undefined` = everything. */
interface ObserverFilter {
  readonly workflows: ReadonlySet<string>;
  readonly agents: ReadonlySet<string>;
}

const filters = new WeakMap<object, ObserverFilter | null>();

/** The filter of an observer instance's class; none for an observer without `workflows` and `agents`. */
function filterOf(observer: ExecutionObserver): ObserverFilter | undefined {
  const cached = filters.get(observer);
  if (cached !== undefined) return cached ?? undefined;
  const meta = observerOf(observer.constructor as Class);
  const filter =
    meta === undefined || (meta.workflows.length === 0 && meta.agents.length === 0)
      ? undefined
      : {
          workflows: new Set(meta.workflows.map((cls) => nameOf(cls))),
          agents: new Set(meta.agents.map((cls) => nameOf(cls))),
        };
  filters.set(observer, filter ?? null);
  return filter;
}

/** Whether the observer asked for the events of shadows (#1665). */
export const includesShadows = (observer: ExecutionObserver): boolean =>
  observerOf(observer.constructor as Class)?.includeShadows === true;

/** The agent an event is about: its own `agent`, else the agent whose step it is; none for the rest. */
function agentOf(event: object): string | undefined {
  if ("agent" in event && typeof event.agent === "string") return event.agent;
  if (!("step" in event)) return undefined;
  const component = (event.step as { readonly component: AgentRetryEvent["step"]["component"] })
    .component;
  return component.kind === ComponentKind.Agent ? component.name : undefined;
}

/** The name of the workflow an event is about: its record's `name`, or the name itself (a pause's events carry no record). */
function workflowNameOf(event: object): string | undefined {
  if (!("workflow" in event)) return undefined;
  const workflow = event.workflow as { readonly name: string } | string;
  return typeof workflow === "string" ? workflow : workflow.name;
}

/** Whether a side of the filter lets a name through: an empty side lets all (an unfiltered side). */
const lets = (names: ReadonlySet<string>, name: string | undefined): boolean =>
  names.size === 0 || (name !== undefined && names.has(name));

/** Whether the observer's `workflows` / `agents` let the event through (an unfiltered side lets all). */
export function isWanted(observer: ExecutionObserver, event: object): boolean {
  const filter = filterOf(observer);
  return (
    filter === undefined ||
    (lets(filter.workflows, workflowNameOf(event)) && lets(filter.agents, agentOf(event)))
  );
}
