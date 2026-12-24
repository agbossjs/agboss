import { MemorySaver } from "../langchain-adapter/checkpoints.js";
import type { Class, Provider } from "../components/injection.js";
import { tokenName } from "../components/injection.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
  optsOutOfLeaseCheck,
  storeDescriptorOf,
} from "../infrastructure/execution-lease.repository.js";
import { idStoreClassOf } from "./id-store-class.js";
import { A2ATaskRepository } from "../infrastructure/a2a-task.repository.js";
import { FencedEffectRepository } from "../infrastructure/fenced-effect.repository.js";
import { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import {
  INFRASTRUCTURE_DEFAULTS,
  InMemoryCheckpointSaver,
  infrastructureContractOf,
} from "../infrastructure/contracts.js";
import { InMemoryCostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { InMemoryPausedExecutionRepository } from "../infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../infrastructure/in-memory-root-execution-queue.repository.js";

/**
 * Which implementation of each infrastructure contract an application runs on, and why (#261):
 * the one class `@Application({ providers })` lists that `extends` the contract, else the built-in
 * default. Read from the declaration only — nothing is created — for `agboss describe` and the
 * assembly warnings.
 */

/** Why an implementation is the one used. */
export enum ImplementationReason {
  /** Listed in `@Application({ providers })`. */
  Listed = "listed",
  /** None listed: the built-in default. */
  Default = "default",
  /** A store the application's `@DatabaseStorage` / `@ClusterStorage` driver provides. */
  Storage = "storage",
}

/** One contract and the class that implements it. */
export interface ImplementationChoice {
  readonly contract: Class;
  readonly implementation: Class;
  readonly reason: ImplementationReason;
}

/** The classes among the listed providers (values bound with `provide(…)` are not implementations). */
const listedClasses = (providers: readonly Provider[]): readonly Class[] =>
  providers.filter((provider): provider is Class => typeof provider === "function");

/**
 * Each contract with its implementation, in the order of the built-in defaults. `fromStorage` names
 * the classes the application's storage drivers provide: they are in `providers` too, but no one listed
 * them there.
 */
export function implementationsOf(
  providers: readonly Provider[],
  fromStorage: ReadonlySet<Class> = new Set(),
): readonly ImplementationChoice[] {
  const listed = listedClasses(providers);
  return [...INFRASTRUCTURE_DEFAULTS].map(([contract, fallback]) => {
    const found = listed.find((cls) => infrastructureContractOf(cls) === contract);
    if (found === undefined)
      return { contract, implementation: fallback, reason: ImplementationReason.Default };
    const reason = fromStorage.has(found)
      ? ImplementationReason.Storage
      : ImplementationReason.Listed;
    return { contract, implementation: found, reason };
  });
}

/** Why a choice is the one used, as `describe` words it. */
const REASON_TEXT: Readonly<Record<ImplementationReason, string>> = {
  [ImplementationReason.Listed]: "listed in @Application providers",
  [ImplementationReason.Default]: "built-in default: none listed",
  [ImplementationReason.Storage]: "provided by the storage's driver",
};

/** `CostLedgerRepository → SqliteCostLedgerRepository (listed in @Application providers)`. */
export const implementationLine = (choice: ImplementationChoice): string =>
  `${tokenName(choice.contract)} → ${tokenName(choice.implementation)} (${REASON_TEXT[choice.reason]})`;

/**
 * The built-in in-memory classes (and LangGraph's `MemorySaver` listed as it is): lost on restart,
 * not shared by instances. A project's own subclass is its own choice and is not flagged.
 */
const IN_MEMORY: readonly Class[] = [
  InMemoryCostLedgerRepository,
  InMemoryPausedExecutionRepository,
  InMemoryCheckpointSaver,
  MemorySaver,
  InMemoryExecutionHistoryRepository,
  InMemoryChildExecutionQueueRepository,
  InMemoryRootExecutionQueueRepository,
];

/** Whether the contract's implementation is a built-in one that keeps its data in memory. */
export function isInMemory(choices: readonly ImplementationChoice[], contract: Class): boolean {
  const choice = choices.find((found) => found.contract === contract);
  return choice !== undefined && IN_MEMORY.includes(choice.implementation);
}

/**
 * One transactional backend (#526), checked at assembly from the declarations only: a listed
 * fenced-effect or outbound-call store checks the lease in its own transaction, so it and the
 * application.s lease store declare one `static store` backend; its violations name the classes, the
 * backends and a fix on the fencing store's own backend (#539); two listed stores of one fencing
 * contract, or of the lease contract, are named too (#539), as are two A2A task stores (#960) — and
 * every violation is reported at once.
 */

/** A fencing contract, what a message calls one of its stores, and its store of each core backend. */
interface FencingContract {
  readonly contract: Class;
  readonly kind: string;
  /** The core's store of this contract on each built-in backend, by name (none is loaded here). */
  readonly coreStores: Readonly<Record<string, string>>;
}

/** The contracts whose stores check the lease in their own transaction (#526). */
const FENCING_CONTRACTS: readonly FencingContract[] = [
  {
    contract: FencedEffectRepository,
    kind: "a fenced-effect store",
    coreStores: {
      "in-memory": "InMemoryFencedEffectRepository",
      sqlite: "SqliteFencedEffectRepository",
    },
  },
  {
    contract: OutboundCallRepository,
    kind: "an outbound-call store",
    coreStores: {
      "in-memory": "InMemoryOutboundCallRepository",
      sqlite: "SqliteOutboundCallRepository",
    },
  },
];

/** The core's lease store on each built-in backend, by name (#539: the hint of a mismatch). */
const CORE_LEASE_STORES: Readonly<Record<string, string>> = {
  "in-memory": "InMemoryExecutionLeaseRepository",
  sqlite: "SqliteExecutionLeaseRepository",
};

/** How a class declares the backend it is on. */
const HOW = 'static store = { backend: "postgres" }';

/** Whether `cls` is `base` or extends it. */
const isOrExtends = (cls: Class, base: Class): boolean =>
  cls === base || Object.prototype.isPrototypeOf.call(base.prototype, cls.prototype);

/** The classes among the listed providers, each once (values bound with `provide(…)` are not stores). */
const uniqueClasses = (providers: readonly Provider[]): readonly Class[] => [
  ...new Set(providers.filter((provider): provider is Class => typeof provider === "function")),
];

/** The declared backend of a store class (#526, #825): its `static store`'s non-empty `backend`, else none. */
export const backendOf = (cls: Class): string | undefined => {
  const { backend } = storeDescriptorOf(cls);
  return backend === "" ? undefined : backend;
};

const isOptedOut = (store: Class): boolean => optsOutOfLeaseCheck(store);

/** `a lease store declaring backend "sqlite" (SqliteExecutionLeaseRepository)`: one to list. */
const storeOn = (
  what: string,
  backend: string,
  known: Readonly<Record<string, string>>,
): string => {
  // #554: the table's own keys only — a backend named "constructor" is no core store
  const core = Object.hasOwn(known, backend) ? known[backend] : undefined;
  return `${what} declaring backend "${backend}"${core === undefined ? "" : ` (${core})`}`;
};

/** Two or more listed stores of one contract (#539): the application has to list one. */
function ambiguityOf(application: string, stores: readonly Class[], what: string): RuleViolation[] {
  if (stores.length < 2) return [];
  const names = stores.map((cls) => `${cls.name}${describedBackend(cls)}`).join(", ");
  return [
    violation(
      "di.ambiguous-implementation",
      `${String(stores.length)} listed classes are ${what}: ${names} — list one`,
      [application],
    ),
  ];
}

const describedBackend = (cls: Class): string => {
  const backend = backendOf(cls);
  return backend === undefined ? " (no backend)" : ` (backend "${backend}")`;
};

/** The violations of one fencing store beside the application's lease store. */
function pairViolations(
  application: string,
  store: Class,
  leases: Class,
  { kind, coreStores }: FencingContract,
): RuleViolation[] {
  const [own, theirs] = [backendOf(store), backendOf(leases)];
  const found: RuleViolation[] = [];
  const undeclared = (message: string) =>
    found.push(violation("application.store-backend-undeclared", message, [application]));
  if (own === undefined)
    undeclared(
      `${store.name} declares no backend: ${kind} checks its leases in its own transaction, so it and its lease store declare the database they are in (${HOW}) and assembly checks it is one — or it opts out with static store = { backend, leaseCheck: LeaseCheck.WithoutDoubleChargeProtection }, losing that protection`,
    );
  if (theirs === undefined)
    undeclared(
      `${leases.name} declares no backend: ${store.name}, ${kind}, checks the application's leases in its own transaction, so the lease store declares the database it is in (${HOW})`,
    );
  if (own !== undefined && theirs !== undefined && own !== theirs)
    found.push(
      violation(
        "application.store-backend-mismatch",
        `${store.name} (backend "${own}") checks its leases in its own transaction, but the application's leases are in ${leases.name} (backend "${theirs}"): a lease taken over meanwhile would not stop its write — list it with ${storeOn("a lease store", own, CORE_LEASE_STORES)}, or list ${storeOn(kind, theirs, coreStores)} in its place`,
        [application],
      ),
    );
  return found;
}

/**
 * Every violation of one transactional backend (#526, #539) in `providers`: two listed lease
 * stores, two listed stores of a fencing contract, and each listed fencing store — unless it opts
 * out with `LeaseCheck.WithoutDoubleChargeProtection` (the start warns) — beside the application's
 * lease store (listed, else the in-memory default). An unlisted default fencing store is checked at
 * its first call (`IdempotencyError.StoreMismatch`).
 */
export function storeBackendViolations(
  application: string,
  providers: readonly Provider[],
): RuleViolation[] {
  const classes = uniqueClasses(providers);
  const leaseStores = listedOf(classes, ExecutionLeaseRepository);
  const found = ambiguityOf(application, leaseStores, "lease stores (ExecutionLeaseRepository)");
  // #960: two A2A task stores are named like two lease stores (the container refuses them at start)
  found.push(
    ...ambiguityOf(
      application,
      listedOf(classes, A2ATaskRepository),
      "A2A task stores (A2ATaskRepository)",
    ),
  );
  const leases = fencedLeaseStoreOf(providers);
  for (const fencing of FENCING_CONTRACTS) {
    const stores = listedOf(classes, fencing.contract);
    const what = `${fencing.kind.slice(fencing.kind.indexOf(" ") + 1)}s (${fencing.contract.name})`;
    found.push(...ambiguityOf(application, stores, what));
    if (leases === undefined) continue;
    for (const store of stores.filter((cls) => !isOptedOut(cls)))
      found.push(...pairViolations(application, store, leases, fencing));
  }
  return found;
}

/**
 * The lease store the fencing stores check their writes against (#526, #1321e, D6): the durable
 * lease store bound to `EXECUTION_ID_STORE` — what a `@ClusterStorage` application has: the cluster
 * decides who holds the lease, but the database's row (the lease mirrored into it first, the marks
 * and the fence on it) is what a fenced write is checked by — else the listed lease store.
 */
export const fencedLeaseStoreOf = (providers: readonly Provider[]): Class | undefined =>
  idStoreClassOf(providers) ?? leaseStoreOf(providers);

/** The listed classes that are `contract` or extend it. */
const listedOf = (classes: readonly Class[], contract: Class): readonly Class[] =>
  classes.filter((cls) => isOrExtends(cls, contract));

/**
 * The application's lease store (#526): the one listed, else the in-memory default; `undefined`
 * with two listed — the pairing is unknown, their ambiguity is the one problem to fix first.
 */
export function leaseStoreOf(providers: readonly Provider[]): Class | undefined {
  const listed = listedOf(uniqueClasses(providers), ExecutionLeaseRepository);
  return listed.length > 1 ? undefined : (listed[0] ?? InMemoryExecutionLeaseRepository);
}

/** Whether two or more listed classes are `contract` (#960): which one runs is unknown. */
export const hasTwoListed = (providers: readonly Provider[], contract: Class): boolean =>
  listedOf(uniqueClasses(providers), contract).length > 1;

/** The listed fencing stores that opt out of the atomic lease check (#526): the start warns. */
export const notAtomicStoresOf = (providers: readonly Provider[]): readonly Class[] =>
  uniqueClasses(providers).filter(
    (cls) =>
      FENCING_CONTRACTS.some(({ contract }) => isOrExtends(cls, contract)) && isOptedOut(cls),
  );
