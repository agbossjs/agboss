/**
 * #825 — a listed store's `static store` that is no `{ backend, leaseCheck? }` is refused at
 * assembly (`[application.store-descriptor-invalid]`), never read as undeclared or as atomic.
 */
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import {
  Clock,
  IdGenerator,
  StoreClock,
  ExecutionLeaseRepository,
  FencedEffectRepository,
  InMemoryFencedEffectRepository,
  Injectable,
  LeaseCheck,
  OutboundCallRepository,
  type Provider,
  type StoreDescriptor,
} from "../../src/index.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import {
  leaseCheckReasonOf,
  optsOutOfLeaseCheck,
  storeDescriptorOf,
} from "../../src/infrastructure/store-descriptor.js";
import { storesApplication } from "./fixtures/store-backends.fixture.js";

const DEPS = [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository] as const;

/** What a JavaScript store, or a cast, declares as its descriptor. */
const declared = (value: unknown): StoreDescriptor => value as StoreDescriptor;

@Injectable({ deps: DEPS })
class NumberBackendEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({ backend: 5 });
}

@Injectable({ deps: DEPS })
class TypoLeaseCheckEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({
    backend: "in-memory",
    leaseCheck: "without-double-charge",
  });
}

@Injectable({ deps: DEPS })
class ThrowingEffects extends InMemoryFencedEffectRepository {
  static override get store(): StoreDescriptor {
    throw new Error("not readable");
  }
}

async function codesOf(providers: readonly Provider[]): Promise<readonly string[]> {
  try {
    await applicationOf(storesApplication(providers));
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError.GraphRules)) throw error;
    return error.violations.map((found) => `[${found.code}] ${found.message}`);
  }
}

describe("#825: a static store that is no StoreDescriptor", () => {
  it.each([
    [NumberBackendEffects, "names a backend that is no text (number)"],
    [TypoLeaseCheckEffects, "names a leaseCheck that is no LeaseCheck"],
    [ThrowingEffects, "throws when it is read"],
  ])("%o is refused at assembly, naming what is wrong", async (store, problem) => {
    expect(await codesOf([store])).toContainEqual(
      `[application.store-descriptor-invalid] ${store.name}'s static store ${problem}: declare static store: StoreDescriptor = { backend: "postgres" } (leaseCheck: LeaseCheck.WithoutDoubleChargeProtection only to opt out)`,
    );
  });

  it("read on its own: what is no descriptor is undeclared — never an opt-out, never a throw", () => {
    expect(storeDescriptorOf(NumberBackendEffects)).toStrictEqual({ backend: undefined });
    expect(storeDescriptorOf(TypoLeaseCheckEffects)).toStrictEqual({ backend: "in-memory" });
    expect(storeDescriptorOf(ThrowingEffects)).toStrictEqual({ backend: undefined });
    for (const store of [undefined, null, 5, "postgres"])
      expect(storeDescriptorOf({ store })).toStrictEqual({ backend: undefined });
    expect(optsOutOfLeaseCheck(TypoLeaseCheckEffects)).toBe(false);
    expect(LeaseCheck.WithoutDoubleChargeProtection).toBe("without-double-charge-protection");
  });

  it("a declared opt-out is read as one, with its backend; a store that says nothing checks atomically", () => {
    const optedOut = {
      store: { backend: "postgres", leaseCheck: LeaseCheck.WithoutDoubleChargeProtection },
    };

    expect(storeDescriptorOf(optedOut)).toStrictEqual({
      backend: "postgres",
      leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    });
    expect(optsOutOfLeaseCheck(optedOut)).toBe(true);
    expect(optsOutOfLeaseCheck({ store: { backend: "postgres" } })).toBe(false);
    expect(
      storeDescriptorOf({ store: { backend: "sqlite", leaseCheck: LeaseCheck.Atomic } }),
    ).toStrictEqual({ backend: "sqlite", leaseCheck: LeaseCheck.Atomic });
  });

  it("the contracts' own descriptors, as declared: undeclared, atomic where it applies", () => {
    expect(ExecutionLeaseRepository.store).toStrictEqual({ backend: undefined });
    expect(FencedEffectRepository.store).toStrictEqual({
      backend: undefined,
      leaseCheck: LeaseCheck.Atomic,
    });
    expect(OutboundCallRepository.store).toStrictEqual({
      backend: undefined,
      leaseCheck: LeaseCheck.Atomic,
    });
  });
});

@Injectable({ deps: DEPS })
class SilentOptOutEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({
    backend: "in-memory",
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
  });
}

@Injectable({ deps: DEPS })
class BlankReasonEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({
    backend: "in-memory",
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    leaseCheckReason: "  ",
  });
}

@Injectable({ deps: DEPS })
class ReasonedOptOutEffects extends InMemoryFencedEffectRepository {
  static override readonly store: StoreDescriptor = {
    backend: "in-memory",
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    leaseCheckReason: "the ledger is a read replica: a late write is reconciled by the nightly job",
  };
}

@Injectable({ deps: DEPS })
class ReasonOnAtomicEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({
    backend: "in-memory",
    leaseCheck: LeaseCheck.Atomic,
    leaseCheckReason: "not an opt-out",
  });
}

@Injectable({ deps: DEPS })
class NumberReasonEffects extends InMemoryFencedEffectRepository {
  static override readonly store = declared({
    backend: "in-memory",
    leaseCheck: LeaseCheck.WithoutDoubleChargeProtection,
    leaseCheckReason: 7,
  });
}

@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class SilentRecords extends InMemoryExecutionRecordRepository {
  static override readonly store = declared({ backend: undefined });
}

@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class BlankRecords extends InMemoryExecutionRecordRepository {
  static override readonly store = declared({ backend: "" });
}

@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class RemoteRecords extends InMemoryExecutionRecordRepository {
  static override readonly store = declared({ backend: "postgres" });
}

@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class NumberRecords extends InMemoryExecutionRecordRepository {
  static override readonly store = declared({ backend: 5 });
}

describe("#1614: a records store that names no backend", () => {
  const warningsOf = async (providers: readonly Provider[]) =>
    assemblyWarningsOf(await applicationOf(storesApplication(providers))).filter(
      ({ code }) => code === "application.records-backend-undeclared",
    );

  it.each([SilentRecords, BlankRecords])(
    "%o assembles, and the start warns: the class, and what a holder that lost its lease can do",
    async (store) => {
      const found = await warningsOf([store]);

      expect(found).toHaveLength(1);
      expect(found[0]?.message).toMatch(new RegExp(`^${store.name} declares no backend`, "u"));
      expect(found[0]?.message).toContain("a holder that lost its lease can still write its build");
    },
  );

  it("one that names its own, beside leases on another system, is not warned of; nor is the default", async () => {
    expect(await warningsOf([RemoteRecords])).toEqual([]);
    expect(await warningsOf([])).toEqual([]);
  });

  it("a backend that is no text is refused, as on every store that declares one", async () => {
    expect(await codesOf([NumberRecords])).toContainEqual(
      expect.stringMatching(
        /^\[application\.store-descriptor-invalid\] NumberRecords's static store names a backend that is no text \(number\)/u,
      ),
    );
  });
});

describe("#1455 (Decision 104): an opt-out of the atomic lease check says why", () => {
  it.each([SilentOptOutEffects, BlankReasonEffects])(
    "%o without a non-empty leaseCheckReason is [application.lease-check-not-atomic], an error at assembly",
    async (store) => {
      const found = (await codesOf([store])).filter((line) =>
        line.startsWith("[application.lease-check-not-atomic]"),
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain(
        `${store.name} declares LeaseCheck.WithoutDoubleChargeProtection without a leaseCheckReason`,
      );
    },
  );

  it("with a reason it assembles, the start warns and the warning carries the reason", async () => {
    expect((await codesOf([ReasonedOptOutEffects])).join("\n")).not.toContain(
      "lease-check-not-atomic",
    );
    const app = await applicationOf(storesApplication([ReasonedOptOutEffects]));
    expect(
      assemblyWarningsOf(app)
        .map((warning) => `${warning.code} ${warning.message}`)
        .join("\n"),
    ).toMatch(/application\.lease-check-not-atomic .*the ledger is a read replica/u);
  });

  it("a reason on a store that does not opt out, or one that is no text, is a descriptor error", async () => {
    expect(await codesOf([ReasonOnAtomicEffects])).toContainEqual(
      `[application.store-descriptor-invalid] ReasonOnAtomicEffects's static store gives a leaseCheckReason without opting out of the lease check: declare static store: StoreDescriptor = { backend: "postgres" } (leaseCheck: LeaseCheck.WithoutDoubleChargeProtection only to opt out)`,
    );
    expect(await codesOf([NumberReasonEffects])).toContainEqual(
      `[application.store-descriptor-invalid] NumberReasonEffects's static store names a leaseCheckReason that is no text (number): declare static store: StoreDescriptor = { backend: "postgres" } (leaseCheck: LeaseCheck.WithoutDoubleChargeProtection only to opt out)`,
    );
  });

  it("the reason is read trimmed; none or blank reads as none", () => {
    expect(leaseCheckReasonOf(ReasonedOptOutEffects)).toBe(
      "the ledger is a read replica: a late write is reconciled by the nightly job",
    );
    expect(leaseCheckReasonOf(BlankReasonEffects)).toBeUndefined();
    expect(leaseCheckReasonOf(SilentOptOutEffects)).toBeUndefined();
    expect(leaseCheckReasonOf(FencedEffectRepository)).toBeUndefined();
  });
});
