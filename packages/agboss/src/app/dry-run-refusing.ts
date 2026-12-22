import { currentDryRunScope } from "./dry-run-scope.js";
import { refuseSeam } from "./dry-run-registry.js";

/** What a dry run does of a project service that says nothing of its effect (#1620, ADR-0046): its methods refuse. */

/** What to do about a service that says nothing of its effect: say it. */
export const declareEffectOf = (service: string): string =>
  `${service} says nothing of its effect: declare it, @Injectable({ effect: "reads" | "writes-db" | "writes-external" | "writes-idempotent" })`;

/** What an instance carries once its methods refuse a call in a dry run (by the instance, whatever copy of this module did it). */
export const WRAPPED = Symbol.for("agboss.dryRun.refusing");

/** The names of the methods of `instance`, own or inherited from a class (not `Object`'s), but its constructor. */
export function methodNamesOf(instance: object): string[] {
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
export function refusing(original: (...args: unknown[]) => unknown, service: string): object {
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

/** The proxies given out, so one given out again is not wrapped again. */
const given = new WeakSet<object>();

/**
 * `own`, which cannot be patched, behind a proxy: a method read from its class is a refusing stand-in, called on the
 * instance itself (its `#private` fields stay reachable); one it holds itself, and cannot have replaced, is refused as
 * it is read in a dry run — `SimulationError.Refused`, never a `TypeError`.
 */
export function frozenRefusing(own: object, service: string): object {
  if (given.has(own)) return own;
  const proxy = new Proxy(own, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (!Object.hasOwn(target, property)) {
        const standIn = refusing(value as (...args: unknown[]) => unknown, service);
        return (...args: unknown[]): unknown =>
          Reflect.apply(standIn as () => unknown, target, args);
      }
      if (currentDryRunScope() !== undefined)
        refuseSeam("service.undeclared", declareEffectOf(service));
      return value;
    },
  });
  given.add(proxy);
  return proxy;
}
