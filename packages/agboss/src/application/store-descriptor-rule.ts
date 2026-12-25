import type { Class, Provider } from "../components/injection.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { A2ATaskRepository } from "../infrastructure/a2a-task.repository.js";
import {
  ExecutionLeaseRepository,
  LeaseCheck,
} from "../infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import { STORE_CONTRACTS } from "../infrastructure/contracts.js";
import { dataMapOf } from "../infrastructure/data-map.js";
import {
  leaseCheckReasonOf,
  optsOutOfLeaseCheck,
  storeDescriptorOf,
} from "../infrastructure/store-descriptor.js";
import { FencedEffectRepository } from "../infrastructure/fenced-effect.repository.js";
import { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";

/**
 * `[application.store-descriptor-invalid]` (#825): a listed store's `static store` that is no
 * `{ backend, leaseCheck? }` — a backend that is no text, a `leaseCheck` that is no `LeaseCheck`, or
 * one that throws when read — is refused at assembly, never read as undeclared: an unknown
 * `leaseCheck` would read as the atomic check, a backend of another type as none.
 */

/** The contracts whose stores declare their `static store`. */
const DESCRIBED: readonly Class[] = [
  ExecutionLeaseRepository,
  FencedEffectRepository,
  OutboundCallRepository,
  A2ATaskRepository,
  ExecutionRecordRepository,
];

const LEASE_CHECKS: readonly unknown[] = Object.values(LeaseCheck);

/** What is wrong with a declared `leaseCheck` and its `leaseCheckReason` (Decision 104); none when they are whole. */
function leaseCheckProblemOf(declared: object): string | undefined {
  const leaseCheck: unknown = Reflect.get(declared, "leaseCheck");
  if (leaseCheck !== undefined && !LEASE_CHECKS.includes(leaseCheck))
    return "names a leaseCheck that is no LeaseCheck";
  const reason: unknown = Reflect.get(declared, "leaseCheckReason");
  if (reason === undefined) return undefined;
  if (typeof reason !== "string")
    return `names a leaseCheckReason that is no text (${typeof reason})`;
  return leaseCheck === LeaseCheck.WithoutDoubleChargeProtection
    ? undefined
    : "gives a leaseCheckReason without opting out of the lease check";
}

/** What is wrong with what `cls` declares as its `static store`; none when it is one, or absent. */
function problemOf(cls: Class): string | undefined {
  try {
    const declared: unknown = Reflect.get(cls, "store");
    if (declared === undefined) return undefined;
    if (typeof declared !== "object" || declared === null)
      return "is no { backend, leaseCheck? } object";
    const backend: unknown = Reflect.get(declared, "backend");
    if (backend !== undefined && typeof backend !== "string")
      return `names a backend that is no text (${typeof backend})`;
    return leaseCheckProblemOf(declared);
  } catch {
    return "throws when it is read";
  }
}

/** Each listed store whose `static store` is not one, named with what is wrong. */
export function storeDescriptorViolations(
  application: string,
  providers: readonly Provider[],
): RuleViolation[] {
  const stores = providers.filter(
    (provider): provider is Class =>
      typeof provider === "function" &&
      DESCRIBED.some((contract) => provider.prototype instanceof contract),
  );
  return [...new Set(stores)].flatMap((store) => {
    const problem = problemOf(store);
    return problem === undefined
      ? []
      : [
          violation(
            "application.store-descriptor-invalid",
            `${store.name}'s static store ${problem}: declare static store: StoreDescriptor = { backend: "postgres" } (leaseCheck: LeaseCheck.WithoutDoubleChargeProtection only to opt out)`,
            [application],
          ),
        ];
  });
}

/**
 * `[application.lease-check-not-atomic]` as an error (#1455, Decision 104): a listed store that opts out of the
 * atomic lease check with `LeaseCheck.WithoutDoubleChargeProtection` and gives no non-empty `leaseCheckReason`
 * does not assemble — the opt-out stays possible, never silent. With a reason the start only warns.
 */
export function leaseCheckReasonViolations(
  application: string,
  providers: readonly Provider[],
): RuleViolation[] {
  const stores = providers.filter(
    (provider): provider is Class =>
      typeof provider === "function" &&
      DESCRIBED.some((contract) => provider.prototype instanceof contract) &&
      problemOf(provider) === undefined,
  );
  return [...new Set(stores)]
    .filter((store) => optsOutOfLeaseCheck(store) && leaseCheckReasonOf(store) === undefined)
    .map((store) =>
      violation(
        "application.lease-check-not-atomic",
        `${store.name} declares LeaseCheck.WithoutDoubleChargeProtection without a leaseCheckReason: it checks the lease outside its write's transaction, so a holder whose lease was taken over can still write — no protection against a double charge or a second owner's write. Say why in static store = { backend, leaseCheck: LeaseCheck.WithoutDoubleChargeProtection, leaseCheckReason: "…" } (printed by agboss describe), or use LeaseCheck.Atomic`,
        [application],
      ),
    );
}

/**
 * `[store.data-map-missing]` (#1470): a listed store of a framework contract whose `static dataMap`
 * is absent or no `DataMap` is refused at assembly — a store cannot keep rows nobody can say
 * erasure reaches. Its message names the class and what the declaration is.
 */
export function storeDataMapViolations(
  application: string,
  providers: readonly Provider[],
): RuleViolation[] {
  const stores = providers.filter(
    (provider): provider is Class =>
      typeof provider === "function" &&
      STORE_CONTRACTS.some(
        (contract) => provider === contract || provider.prototype instanceof contract,
      ),
  );
  return [...new Set(stores)].flatMap((store) =>
    dataMapOf(store) === undefined
      ? [
          violation(
            "store.data-map-missing",
            `${store.name} declares no data map: declare static dataMap: DataMap = { collections } — each collection the store keeps, what its columns hold (DataKind), how erasure treats its rows (ErasureAction) and the column each key is carried in — or NO_DATA for a store that keeps nothing of a person`,
            [application],
          ),
        ]
      : [],
  );
}

/**
 * `[application.records-backend-undeclared]` (#1614): the listed records stores that name no backend. Whether the application's leases are on
 * their database is then unknown, so a build is recorded on an execution without a proof of the lease in the store. A warning, never a
 * refusal: a store whose leases are on another system is right once it names its own.
 */
export const recordsWithoutBackend = (providers: readonly Provider[]): readonly string[] => {
  const stores = providers.filter(
    (provider): provider is Class =>
      typeof provider === "function" && provider.prototype instanceof ExecutionRecordRepository,
  );
  return [...new Set(stores)]
    .filter((store) => (storeDescriptorOf(store).backend ?? "") === "")
    .map(
      (store) =>
        `${store.name} declares no backend: whether the leases are on its database is unknown, so only a holder's own process checks its lease before it records its build on an execution — a holder that lost its lease can still write its build, and another build then takes the execution without the check that it can continue it. Name the database in static store = { backend: "postgres" }, the same text as on the lease store of that database, or your own when the leases are on another system`,
    );
};
