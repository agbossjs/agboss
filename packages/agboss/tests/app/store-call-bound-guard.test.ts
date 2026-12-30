/**
 * #928 AC1 guard — the bound covers every call of every bounded contract: a store that never
 * answers any method of its contract is given up on, and nothing about the store but its calls
 * changes (`instanceof`, `#private` fields, `static store`, the in-memory lease check, a joined
 * `runOnce`), and the proxy is never stacked.
 */
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { describe, expect, it } from "vitest";
import { FencedEffectRepository, IdempotencyRunStatus } from "../../src/index.js";
import { boundedStoreOf, MAINTENANCE_METHODS, targetOf } from "../../src/app/store-call-bound.js";
import { LONG_CALL_BOUND, RENEW_BOUND, STORE_CALL_BOUND } from "../../src/app/lease-fence.js";
import { StoreBounds } from "../../src/app/store-bounds.js";
import type { Class } from "../../src/components/injection.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import {
  BOUNDED_CONTRACTS,
  INFRASTRUCTURE_DEFAULTS,
  boundedContractOf,
} from "../../src/infrastructure/contracts.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { servedBuildStore } from "../../src/infrastructure/sqlite/sqlite-served-builds.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  book,
  DoubleChargeWorkflowStart,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import { StoreBoundApplication } from "./fixtures/store-bound.application.js";

const test = testWith(StoreBoundApplication, { storage: "listed" });

/** The names of the functions on `cls`'s prototype chain, below `Object`. */
function methodsOf(cls: Class): string[] {
  const names = new Set<string>();
  for (let proto: object | null = cls.prototype; proto !== null && proto !== Object.prototype;) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const value = Object.getOwnPropertyDescriptor(proto, name)?.value;
      if (name !== "constructor" && typeof value === "function") names.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...names];
}

/** Every bounded contract with the methods its built-in default has. */
const CONTRACTS: readonly (readonly [Class, readonly string[]])[] = [...BOUNDED_CONTRACTS].map(
  (contract) => [contract, methodsOf(INFRASTRUCTURE_DEFAULTS.get(contract) ?? contract)],
);

const HOOKS: ReadonlySet<string> = new Set(["onInit", "onStart", "onStop", "onDestroy"]);

/** A store whose every method of `names` never answers. */
const silent = (names: readonly string[]): object =>
  Object.fromEntries(names.map((name) => [name, () => new Promise<never>(() => undefined)]));

describe("#928 AC1 guard: every method of every bounded contract is bounded", () => {
  it("the bounded contracts are every infrastructure contract but the clock, ids and logger", () => {
    expect(CONTRACTS.length).toBeGreaterThanOrEqual(15);
    expect([...BOUNDED_CONTRACTS].map((contract) => contract.name)).not.toContain("Clock");
  });

  for (const [contract, names] of CONTRACTS) {
    it(`${contract.name}: a silent store is given up on at the bound of each method`, async () => {
      const clock = new VirtualClock();
      const bounded = boundedStoreOf(contract, silent(names), new StoreBounds(clock));
      for (const name of names.filter((one) => !HOOKS.has(one))) {
        const call: unknown = Reflect.get(bounded, name);
        if (typeof call !== "function") throw new TypeError(`${name} is not a function`);
        const answer: unknown = Reflect.apply(call, bounded, []);
        const settled = Promise.race([
          Promise.resolve(answer).then(
            () => "answered",
            (error: unknown) => error,
          ),
          Promise.resolve("pending"),
        ]);
        expect(await settled).toBe("pending");
        const isLong = MAINTENANCE_METHODS.test(name) || contract === FileRepository;
        const bound = isLong
          ? LONG_CALL_BOUND
          : name === "renew" && contract === ExecutionLeaseRepository
            ? RENEW_BOUND
            : STORE_CALL_BOUND;
        const rejects = Promise.resolve(answer).then(
          () => undefined,
          (error: unknown) => error,
        );
        await clock.advance(bound);
        const error = await rejects;
        expect(error, `${contract.name}.${name}`).toBeInstanceOf(StoreError.CallTimeout);
        expect(error).toMatchObject({
          operation: name,
          timeout: bound,
        });
      }
    });
  }

  it("the build store of the records (`records.builds`) is bounded call by call as the records are", async () => {
    const clock = new VirtualClock();
    const { builds } = new InMemoryExecutionRecordRepository(clock, randomIdGenerator);
    const names = Object.keys(servedBuildStore(builds, undefined as never));
    expect(names).toContain("stampExecution");
    const store = { builds: silent(names) };
    const bounded = boundedStoreOf(ExecutionRecordRepository, store, new StoreBounds(clock));
    expect(bounded.builds).toBe(bounded.builds);
    const long = ["forgetExecutionBuilds", "sweepSnapshots"];
    expect(names).toEqual(expect.arrayContaining(long));
    for (const name of names) {
      const timeout = long.includes(name) ? LONG_CALL_BOUND : STORE_CALL_BOUND;
      const call = Reflect.get(bounded.builds, name) as () => Promise<unknown>;
      const rejects = call().then(
        () => undefined,
        (error: unknown) => error,
      );
      await clock.advance(timeout);
      const error = await rejects;
      expect(error, name).toBeInstanceOf(StoreError.CallTimeout);
      expect(error).toMatchObject({ operation: `builds.${name}`, timeout });
    }
  });

  it("a store of the application's own that is frozen, or whose build store is, is bounded the same", async () => {
    const clock = new VirtualClock();
    const builds = {
      asked: 0,
      stampExecution() {
        this.asked += 1;
        return new Promise<never>(() => undefined);
      },
    };
    const locked = Object.defineProperty({ ...builds }, "stampExecution", {
      value: () => new Promise<never>(() => undefined),
    });
    for (const store of [
      { builds: Object.freeze({ stampExecution: () => new Promise<never>(() => undefined) }) },
      {
        builds: Object.defineProperty(locked, "stampExecution", {
          writable: false,
          configurable: false,
        }),
      },
      Object.freeze({ builds, hasThread: () => Promise.resolve(true) }),
    ]) {
      const bounded = boundedStoreOf(ExecutionRecordRepository, store, new StoreBounds(clock));
      expect(targetOf(bounded)).toBe(store);
      expect(Object.keys(bounded)).toEqual(Object.keys(store));
      const stamped = bounded.builds.stampExecution().then(undefined, (error: unknown) => error);
      await clock.advance(STORE_CALL_BOUND);
      expect(await stamped).toBeInstanceOf(StoreError.CallTimeout);
      if ("hasThread" in bounded) expect(await bounded.hasThread()).toBe(true);
    }
    // a method keeps the store as its `this`
    expect(builds.asked).toBe(1);
  });

  it.each([
    ["a sealed store", (store: object) => Object.seal(store)],
    [
      "a store with one locked property",
      (store: object) => Object.defineProperty(store, "id", { value: 1 }),
    ],
    ["an ordinary store", (store: object) => store],
  ])(
    "%s: what is assigned, defined and deleted through the bounded one is the store's",
    async (_name, made) => {
      const answering = (answer: string) => () => Promise.resolve(answer);
      const read = answering("first");
      const store = made({ read, note: "a", builds: made({ read }) }) as {
        read: () => Promise<string>;
        note?: string;
        builds: { read: () => Promise<string> };
      };
      const bounded = boundedStoreOf(
        ExecutionRecordRepository,
        store,
        new StoreBounds(new VirtualClock()),
      );
      for (const [front, behind] of [
        [bounded, store],
        [bounded.builds, store.builds],
      ] as const) {
        const second = answering("second");
        front.read = second;
        expect(behind.read).toBe(second);
        expect(await front.read()).toBe("second");
        const third = answering("third");
        // a spy defines it as the descriptor it was shown
        Object.defineProperty(front, "read", {
          ...Object.getOwnPropertyDescriptor(front, "read"),
          value: third,
        });
        expect(behind.read).toBe(third);
        expect(Object.getOwnPropertyDescriptor(front, "read")?.value).toBe(third);
        expect(Reflect.ownKeys(front)).toEqual(Reflect.ownKeys(behind));
      }
      expect(Reflect.deleteProperty(bounded, "note")).toBe(!Object.isSealed(store));
      expect(["note" in bounded, "note" in store]).toEqual(
        Object.isSealed(store) ? [true, true] : [false, false],
      );
    },
  );

  it("a frozen store takes no change through the bounded one, and says so as it would itself", () => {
    const store = Object.freeze({ note: "a" }) as { note: string; more?: string };
    const bounded = boundedStoreOf(
      ExecutionRecordRepository,
      store,
      new StoreBounds(new VirtualClock()),
    );
    expect(() => {
      bounded.note = "b";
    }).toThrow(TypeError);
    expect(() => {
      bounded.more = "b";
    }).toThrow(TypeError);
    expect(Reflect.defineProperty(bounded, "note", { value: "b" })).toBe(false);
    expect(Reflect.deleteProperty(bounded, "note")).toBe(false);
    expect(bounded).toEqual({ note: "a" });
  });

  it("a lock the bounded one could not show is refused, and the store is left as it was", () => {
    const store: { id?: number; note: string } = { note: "a" };
    Object.defineProperty(store, "id", { value: 1 });
    const bounded = boundedStoreOf(
      ExecutionRecordRepository,
      store,
      new StoreBounds(new VirtualClock()),
    );
    expect(Reflect.defineProperty(bounded, "note", { configurable: false })).toBe(false);
    expect(Reflect.preventExtensions(bounded)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(store, "note")?.configurable).toBe(true);
    expect(Object.isExtensible(store)).toBe(true);
    bounded.note = "b";
    expect(store.note).toBe("b");
  });

  it("only an object that is the records' build store is bounded: another object, a text or none is answered as it is", () => {
    const files = { read: () => Promise.resolve("a") };
    const parts = new StoreBounds(new VirtualClock());
    const boundedOf = <T extends object>(store: T): T =>
      boundedStoreOf(ExecutionRecordRepository, store, parts);

    expect(boundedOf({ files }).files).toBe(files);
    expect(boundedOf({ builds: "none" }).builds).toBe("none");
    expect(boundedOf({ builds: null }).builds).toBeNull();
  });

  it("only a named method of the build store is a store call: a value and a symbol's method are its own", () => {
    const iterate = function* (): Generator<number> {
      yield 1;
    };
    const store = { builds: { note: "a", [Symbol.iterator]: iterate } };
    const { builds } = boundedStoreOf(
      ExecutionRecordRepository,
      store,
      new StoreBounds(new VirtualClock()),
    );

    expect(builds.note).toBe("a");
    expect(builds[Symbol.iterator]).toBe(iterate);
    expect([...builds]).toEqual([1]);
  });

  it("an ordinary store stands behind the bounded one itself: closed to new properties through it, the store is", () => {
    const store: Record<string, unknown> = { note: "a" };
    const bounded = boundedStoreOf(
      ExecutionRecordRepository,
      store,
      new StoreBounds(new VirtualClock()),
    );

    expect(Reflect.preventExtensions(bounded)).toBe(true);

    expect(Object.isExtensible(store)).toBe(false);
  });

  it("a store with one locked property: one it does not have is shown as none, and one defined on it is as asked", () => {
    const store: Record<string, unknown> = Object.defineProperty({}, "id", { value: 1 });
    const bounded = boundedStoreOf(
      ExecutionRecordRepository,
      store,
      new StoreBounds(new VirtualClock()),
    );
    expect(Object.getOwnPropertyDescriptor(bounded, "more")).toBeUndefined();

    const asked = { value: 2, configurable: true, enumerable: true, writable: true };
    Object.defineProperty(bounded, "more", asked);

    expect(Object.getOwnPropertyDescriptor(store, "more")).toEqual(asked);
  });

  it("MAINTENANCE_METHODS is exactly the sweeps (deleteExpired and the delete…Before not yet renamed), each of them bounded by 5 minutes", () => {
    const found = new Set(
      CONTRACTS.flatMap(([, names]) => names).filter((name) =>
        /^(?:delete\w*(Before|Expired)|compact\w*Before)$/u.test(name),
      ),
    );
    expect([...found].sort()).toEqual([
      "compactPayloadsBefore",
      "deleteByMadeAtBefore",
      "deleteByResolvedAtBefore",
      // #1689: the GC of ended trees' fence rows, a sweep like the others
      "deleteCollectableFencesBefore",
      "deleteEndedTreeMetadataBefore",
      "deleteExpired",
      "deleteExpiredBefore",
      // #1615: the retention of the schedules' fires
      "deleteFiresBefore",
    ]);
    expect([...found].every((name) => MAINTENANCE_METHODS.test(name))).toBe(true);
  });
});

describe("#928 AC1 guard: the store behind the proxy is the same store", () => {
  test("instanceof, #private, static store, inMemoryLeaseMismatch and a Joined runOnce work through the proxy", async ({
    app,
  }) => {
    resetFencedEffect();
    await app.ready();
    const effects = app.resolve(FencedEffectRepository);
    expect(effects).toBeInstanceOf(InMemoryFencedEffectRepository);
    expect(targetOf(effects)).not.toBe(effects);
    expect(effects.constructor).toBe(targetOf(effects).constructor);
    expect(Reflect.get(effects.constructor, "store")).toEqual({ backend: "in-memory" });
    const leases = app.resolve(ExecutionLeaseRepository);
    expect(leases).toBeInstanceOf(ExecutionLeaseRepository);

    const result = await execute(app, DoubleChargeWorkflowStart, { text: "order-8" });

    expect(result.output).toEqual({ chargeId: "order-8" });
    expect(book.runs.map((run) => run.status)).toEqual([
      IdempotencyRunStatus.Ran,
      IdempotencyRunStatus.Joined,
    ]);
  });

  test("never wrapped twice; get(Contract) and get(ConcreteClass) give one proxy", async ({
    app,
  }) => {
    await app.ready();
    const bounds = new StoreBounds(new VirtualClock());
    const once = boundedStoreOf(FencedEffectRepository, silent(["runOnce"]), bounds);
    expect(boundedStoreOf(FencedEffectRepository, once, bounds)).toBe(once);
    expect(targetOf(targetOf(once))).toBe(targetOf(once));

    const byContract = app.resolve(FencedEffectRepository);
    expect(app.resolve(InMemoryFencedEffectRepository)).toBe(byContract);
    expect(byContract).toBeInstanceOf(InMemoryFencedEffectRepository);
    expect(boundedContractOf(InMemoryFencedEffectRepository)).toBe(FencedEffectRepository);
  });
});
