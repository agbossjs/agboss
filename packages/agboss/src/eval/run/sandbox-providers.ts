import { channelTargetOf } from "../../channels/pause-targets.js";
import type { ContainerOptions } from "../../components/container/container.js";
import {
  injectAsOf,
  tokenName,
  type Class,
  type ServiceEntry,
  type Token,
} from "../../components/injection.js";

/**
 * The `sandbox` of a suite of a workflow (#884) as an attempt's container takes it: each listed class stands wherever
 * a port it serves — a class it extends, one its `injectAs` names, the pause target of a channel — or itself is asked
 * for, over whatever the application, its workflows or a profile bind there; each value stands for its token.
 */

/** Every class a sandbox class stands for. */
function servedBy(cls: Class): readonly Class[] {
  const served: Class[] = [cls, ...injectAsOf(cls)];
  for (
    let parent: unknown = Object.getPrototypeOf(cls);
    typeof parent === "function" && parent !== Function.prototype;
    parent = Object.getPrototypeOf(parent)
  )
    served.push(parent as Class);
  const target = channelTargetOf(cls);
  return target === undefined ? served : [...served, target];
}

/** The ports a class names itself (`injectAs`, a channel's target): two sandbox classes for one of them are a mistake. */
const namedBy = (cls: Class): readonly Class[] => {
  const target = channelTargetOf(cls);
  return target === undefined ? injectAsOf(cls) : [...injectAsOf(cls), target];
};

/** Which class stands for which: the ports each names itself, one class each, and every class it extends. */
function replacementsOf(classes: readonly Class[]): ReadonlyMap<Class, Class> {
  const replacements = new Map<Class, Class>();
  const named = new Map<Class, Class>();
  for (const cls of classes) {
    for (const port of namedBy(cls)) {
      const first = named.get(port);
      if (first !== undefined && first !== cls)
        throw new Error(
          `eval.sandbox-ambiguous: ${tokenName(first)} and ${tokenName(cls)} both stand for ${tokenName(port)} — list one in sandbox`,
        );
      named.set(port, cls);
    }
    for (const served of servedBy(cls)) replacements.set(served, cls);
  }
  return replacements;
}

/** The container options of an attempt over the sandbox: a test's own mocks stay over it. */
export function sandboxedContainer(
  options: ContainerOptions | undefined,
  sandbox: readonly ServiceEntry[],
): ContainerOptions {
  const classes: Class[] = [];
  const values = new Map<Token, unknown>();
  for (const entry of sandbox)
    if (typeof entry === "function") classes.push(entry);
    else values.set(entry.provide, entry.useValue);
  return {
    ...options,
    overrides: new Map([...values, ...(options?.overrides ?? [])]),
    replacements: new Map([...replacementsOf(classes), ...(options?.replacements ?? [])]),
  };
}
