import { workflowModules, type AssembledApplication } from "../application/assemble.js";
import { Idempotency } from "../app/idempotency.js";
import { depsOf } from "../components/container/container.js";
import { Registrations, type ProviderModule } from "../components/container/registrations.js";
import { Injectable } from "../components/decorators.js";
import { tokenName, type Class, type Token } from "../components/injection.js";
import {
  CONTAINER_DEFAULTS,
  INFRASTRUCTURE_DEFAULTS,
  infrastructureContractOf,
  STORE_CONTRACTS,
} from "../infrastructure/contracts.js";
import { SqliteConnection } from "../infrastructure/sqlite/sqlite-connection.js";
import { SQLITE_STORES } from "../storage/drivers.js";
import { STORAGE_SETTINGS_TOKENS } from "../storage/settings.js";
import type { Detachment } from "./detached-application.js";
import { TestSetupError } from "./errors.js";
import { ProofDatabaseStorage, ProofSqliteConnection } from "./proof-database.js";
import { workflowComponentsOf } from "./workflow-parts.js";

/**
 * What one workflow of an application needs replaced for its proof (#1625). A project's own component may be made with the
 * application's database itself: on the framework's `SqliteConnection` it gets a database in memory. The connection of a
 * store package, and a store injected by its own class, have no stand-in: the workflow that reaches one is refused, by
 * name, and in the proof of any other workflow the component is not constructed.
 */

const isClass = (value: unknown): value is Class => typeof value === "function";

const SETTINGS: ReadonlySet<Token> = new Set(STORAGE_SETTINGS_TOKENS);

/** What a class is constructed with that no proof can give it, and why. */
interface Unreplaceable {
  readonly owner: Class;
  readonly why: string;
}

const behindTokenOf = (owner: Class, token: Token, contract: Class): string =>
  `${owner.name} injects ${tokenName(token)}, behind which the application gives a store of its own, so a proof with no test cannot give it a store in memory: inject the contract, ${contract.name}, or write a test of the workflow`;

/** The first dependency of `owner` with no stand-in. */
function unreplaceableOf(owner: Class, { tokens }: Detachment): Unreplaceable | undefined {
  for (const dep of depsOf(owner)) {
    const behind = tokens.get(dep);
    if (behind !== undefined) return { owner, why: behindTokenOf(owner, dep, behind) };
    if (!isClass(dep) || dep === SqliteConnection) continue;
    // a connection is what reads the settings of the application's storage
    if (depsOf(dep).some((inner) => SETTINGS.has(inner)))
      return {
        owner,
        why: `${owner.name} works on ${dep.name}, the connection of the application's own storage, which a proof with no test never opens: write a test of the workflow`,
      };
    const contract = infrastructureContractOf(dep);
    if (contract === undefined || !STORE_CONTRACTS.includes(contract) || dep === contract) continue;
    if (isOwnStore(dep))
      return {
        owner,
        why: `${owner.name} injects the store ${dep.name} by its own class, so a proof with no test cannot give it a store in memory: inject its contract, ${contract.name}, or write a test of the workflow`,
      };
  }
  return undefined;
}

/** A store that is neither the framework's in memory nor its SQLite one. */
const isOwnStore = (store: Class): boolean =>
  ![...INFRASTRUCTURE_DEFAULTS.values(), ...SQLITE_STORES].includes(store);

/** The class each token is given: by the `modules` nearest to the workflow, then by every other. */
function classFinder(
  near: readonly ProviderModule[],
  all: readonly ProviderModule[],
): (token: Token, dependant: Class) => Class | undefined {
  const places = [near, all].map(
    (modules) => new Registrations(modules, new Map(), CONTAINER_DEFAULTS),
  );
  return (token, dependant) => {
    for (const place of places) {
      const found = place.find(token, dependant.name);
      if (found !== undefined) return found.kind === "class" ? found.cls : undefined;
    }
    return isClass(token) ? token : undefined;
  };
}

/** `roots` and every class they are constructed with, a port by the class that serves it. */
function closureOf(
  roots: readonly Class[],
  classFor: ReturnType<typeof classFinder>,
): ReadonlySet<Class> {
  const reached = new Set<Class>(roots);
  for (const cls of reached)
    for (const dep of depsOf(cls)) {
      const given = classFor(dep, cls);
      if (given !== undefined) reached.add(given);
    }
  return reached;
}

/** Serves `component` in the proof of a workflow that does not reach it: the start constructs whatever is listed. */
function absentFor(component: Class): Class {
  @Injectable({ deps: [], injectAs: [component] })
  class NotInThisProof {}
  return NotInThisProof;
}

/** How a workflow's proof runs. */
export interface DetachedParts {
  /** The storage in place of the application's; `undefined`: the built-in stores in memory. */
  readonly storage: Class | undefined;
  /** What stands for classes the application's containers would construct, as the `services` of a test. */
  readonly services: readonly Class[];
  /** Whether a component of the workflow injects `Idempotency`: what holds the seams of a recovery. */
  readonly hasSeams: boolean;
}

/** What the proof of `assembled`'s one workflow (and its children) replaces; refused when something it reaches cannot be. */
export function detachedPartsOf(
  assembled: AssembledApplication,
  detachment: Detachment,
): DetachedParts {
  const { modules, workflows, observers, budgets } = assembled;
  const own = workflowModules(workflows.map((one) => one.graph.type));
  const classFor = classFinder([...own, ...modules.slice(0, 1)], modules);
  const reached = closureOf(
    [...workflows.flatMap(workflowComponentsOf), ...observers, ...budgets],
    classFor,
  );
  for (const cls of reached) {
    const found = unreplaceableOf(cls, detachment);
    if (found !== undefined) throw new TestSetupError({ message: found.why });
  }
  const listed = modules.flatMap((module) => module.providers).filter(isClass);
  const absent = [...new Set(listed)].filter(
    (cls) =>
      !reached.has(cls) &&
      (detachment.shared.has(cls) ||
        [...closureOf([cls], classFor)].some(
          (one) => unreplaceableOf(one, detachment) !== undefined,
        )),
  );
  return {
    storage: reached.has(SqliteConnection) ? ProofDatabaseStorage : undefined,
    services: [ProofSqliteConnection, ...absent.map(absentFor)],
    hasSeams: reached.has(Idempotency),
  };
}
