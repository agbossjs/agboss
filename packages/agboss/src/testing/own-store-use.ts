import { depsOf } from "../components/container/container.js";
import { implementsContract } from "../components/container/registrations.js";
import { isClassProvider, type Class, type Provider, type Token } from "../components/injection.js";
import { reachedBy } from "./in-memory-stores.js";

/**
 * Who injects a store that was taken out of an application (#1625, #1609): by the store's own class, or by what the
 * application served it behind. Nothing in memory stands in for either, so a test and an eval attempt refuse it by name,
 * before anything is constructed.
 */

/** What the test gives a stand-in for: a class it is created instead of, a token it gives a value. */
export type StandIns = Pick<ReadonlySet<Token>, "has">;

/** A component and the taken-out store it injects: `token` when it does so by what the store was served behind, else by its own class. */
export interface OwnStoreUse {
  readonly by: Class;
  readonly store: Class;
  readonly token?: Token;
}

/** What was taken out. */
export interface TakenStores {
  /** The classes the application served behind a token or a port, by that token. */
  readonly behind: ReadonlyMap<Token, Class>;
  /** Whether a class is a store that is not there now, or makes one. */
  readonly isGone: (cls: Class) => boolean;
  /** Whether a class is itself one of the stores: what it injects is no component's doing. */
  readonly isStore: (cls: Class) => boolean;
}

/**
 * `components` and what the container creates for them out of the listed `providers`: the class behind a port, a base class or a
 * token they inject, what that one injects, and so on. What a stand-in takes the place of is not followed.
 */
function servedTo(
  components: Iterable<Class>,
  providers: readonly Provider[],
  replaced: StandIns,
): ReadonlySet<Class> {
  const served = new Set(components);
  const servedFor = (dep: Token): readonly Class[] =>
    providers.flatMap((one): readonly Class[] => {
      if (typeof one !== "function")
        return isClassProvider(one) && one.provide === dep ? [one.useClass] : [];
      return typeof dep === "function" && implementsContract(one, dep) ? [one] : [];
    });
  // a set hands out what is added while it is read
  for (const cls of served)
    for (const dep of depsOf(cls)) {
      if (replaced.has(dep)) continue;
      for (const one of [...(typeof dep === "function" ? [dep] : []), ...servedFor(dep)])
        if (!replaced.has(one)) served.add(one);
    }
  return served;
}

/** The first of `used`, or of what they are constructed with, that injects what a taken-out store was served behind. */
function useBehind(
  used: ReadonlySet<Class>,
  behind: TakenStores["behind"],
  replaced: StandIns,
): OwnStoreUse | undefined {
  for (const by of new Set([...used, ...reachedBy([...used], replaced)])) {
    const deps = replaced.has(by) ? [] : depsOf(by);
    for (const token of deps.filter((dep) => !replaced.has(dep))) {
      const store = behind.get(token);
      if (store !== undefined) return { by, store, token };
    }
  }
  return undefined;
}

/** The first of `components`, or of what they are given out of the `listed` providers, that injects a store of `taken`. */
export function ownStoreUseOf(
  components: Iterable<Class>,
  listed: readonly Provider[],
  { behind, isGone, isStore }: TakenStores,
  replaced: StandIns,
): OwnStoreUse | undefined {
  const used = servedTo(components, listed, replaced);
  const byToken = useBehind(used, behind, replaced);
  if (byToken !== undefined) return byToken;
  const created = [...used].filter((one) => !replaced.has(one) && !isStore(one));
  for (const by of new Set([...created, ...reachedBy(created, replaced)]))
    for (const store of depsOf(by))
      if (typeof store === "function" && !replaced.has(store) && isGone(store))
        return { by, store };
  return undefined;
}
