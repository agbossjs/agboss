/** #1356: the gate every SQLite implementation's methods go through, and the guard of every statement of the connection. */
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIFECYCLE_HOOKS } from "../../../src/components/container/lifecycle-hooks.js";
import { CleanAttempt } from "../../../src/infrastructure/sqlite/sqlite-attempt.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { gatedSqliteImplementation } from "../../../src/infrastructure/sqlite/sqlite-gate.js";
import { guardedDatabase } from "../../../src/infrastructure/sqlite/sqlite-guard.js";
import { SqliteMutex } from "../../../src/infrastructure/sqlite/sqlite-mutex.js";
import {
  inSqliteOperation,
  ServedGroups,
} from "../../../src/infrastructure/sqlite/sqlite-served.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const settle = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("#1356: the gate of an implementation", () => {
  const connection = () => new SqliteConnection({ kind: "sqlite", path: ":memory:" });

  it("wraps each method and gives it its name, the flags the options name, and the work as one gated call", () => {
    class Impl {
      constructor(readonly connection: SqliteConnection) {}
      plain(value: number): number {
        return value + 1;
      }
      ahead(): string {
        return "ahead";
      }
      renewing(): string {
        return "renewing";
      }
    }
    const held = connection();
    const gate = vi.spyOn(held, "gate");
    gatedSqliteImplementation(
      Impl,
      { priority: ["ahead", "renewing"], renewals: ["renewing"] },
      (instance) => (instance instanceof Impl ? instance.connection : undefined),
    );
    const impl = new Impl(held);

    expect(impl.plain(1)).toBe(2);
    expect(gate).toHaveBeenLastCalledWith(expect.any(Function), {
      isPriority: false,
      isRenewal: false,
    });
    expect(impl.ahead()).toBe("ahead");
    expect(gate).toHaveBeenLastCalledWith(expect.any(Function), {
      isPriority: true,
      isRenewal: false,
    });
    expect(impl.renewing()).toBe("renewing");
    expect(gate).toHaveBeenLastCalledWith(expect.any(Function), {
      isPriority: true,
      isRenewal: true,
    });
    expect(Reflect.get(Impl.prototype, "plain").name).toBe("plain");
    expect(Reflect.get(Impl.prototype, "ahead").name).toBe("ahead");
  });

  it("never wraps the constructor and the methods the options leave ungated", () => {
    class Impl {
      constructor(readonly connection: SqliteConnection) {}
      queues(): string {
        return "queues";
      }
    }
    const original = Reflect.get(Impl.prototype, "queues");
    const held = connection();
    const gate = vi.spyOn(held, "gate");
    gatedSqliteImplementation(Impl, { ungated: ["queues"] }, (instance) =>
      instance instanceof Impl ? instance.connection : undefined,
    );

    expect(new Impl(held).queues()).toBe("queues");
    expect(gate).not.toHaveBeenCalled();
    expect(Impl.prototype.constructor).toBe(Impl);
    expect(Reflect.get(Impl.prototype, "queues")).toBe(original);
  });

  it.each(LIFECYCLE_HOOKS)(
    "never queues the lifecycle hook %s on the connection's mutex (#1324)",
    (hook) => {
      class Impl {
        constructor(readonly connection: SqliteConnection) {}
        queues(): string {
          return "queues";
        }
      }
      Reflect.set(Impl.prototype, hook, () => hook);
      const original: unknown = Reflect.get(Impl.prototype, hook);
      const held = connection();
      const gate = vi.spyOn(held, "gate");
      gatedSqliteImplementation(Impl, {}, (instance) =>
        instance instanceof Impl ? instance.connection : undefined,
      );
      const impl = new Impl(held);

      expect(Reflect.apply(Reflect.get(impl, hook) as () => string, impl, [])).toBe(hook);
      expect(gate).not.toHaveBeenCalled();
      expect(Reflect.get(Impl.prototype, hook)).toBe(original);
      expect(impl.queues()).toBe("queues");
      expect(gate).toHaveBeenCalledTimes(1);
    },
  );

  it("skips what is no method, and a method that is a gate already is not wrapped twice", () => {
    class Impl {
      constructor(readonly connection: SqliteConnection) {}
      get thing(): number {
        return Number(this.connection.database.isOpen);
      }
      work(): string {
        return "work";
      }
    }
    Object.defineProperty(Impl.prototype, "data", { value: 5, writable: true });
    const held = connection();
    const gate = vi.spyOn(held, "gate");
    const connectionOf = (instance: object) =>
      instance instanceof Impl ? instance.connection : undefined;

    gatedSqliteImplementation(Impl, {}, connectionOf);
    const once = Reflect.get(Impl.prototype, "work");
    gatedSqliteImplementation(Impl, {}, connectionOf);

    expect(Reflect.get(Impl.prototype, "work")).toBe(once);
    expect(new Impl(held).work()).toBe("work");
    expect(gate).toHaveBeenCalledTimes(1);
    expect(new Impl(held).thing).toBe(1);
    expect(Reflect.get(Impl.prototype, "data")).toBe(5);
  });

  it("runs a method as it is when the instance holds no connection", () => {
    class Impl {
      work(): string {
        return "work";
      }
    }
    gatedSqliteImplementation(Impl, {}, () => undefined);
    expect(new Impl().work()).toBe("work");
  });

  it("an async generator method is not gated: its steps are marked as the connection's operation, and its end reaches the body", async () => {
    const finished: string[] = [];
    class Impl {
      constructor(readonly connection: SqliteConnection | undefined) {}
      async *stream(): AsyncGenerator<number, string, undefined> {
        try {
          yield 1;
          yield 2;
          return "done";
        } finally {
          finished.push("body ended");
        }
      }
    }
    const original = Reflect.get(Impl.prototype, "stream");
    const held = connection();
    const gate = vi.spyOn(held, "gate");
    gatedSqliteImplementation(Impl, {}, (instance) =>
      instance instanceof Impl ? instance.connection : undefined,
    );

    const seen: unknown[] = [];
    const stream = new Impl(held).stream();
    for (let step = await stream.next(); step.done !== true; step = await stream.next())
      seen.push(step.value);
    expect(seen).toEqual([1, 2]);
    expect(gate).not.toHaveBeenCalled();
    expect(finished).toEqual(["body ended"]);

    // a consumer that stops early ends the body too
    finished.length = 0;
    for await (const value of new Impl(held).stream()) {
      expect(value).toBe(1);
      break;
    }
    expect(finished).toEqual(["body ended"]);

    // the stream of an instance with a connection is a wrapper, one without is the body itself
    expect(Object.getPrototypeOf(new Impl(held).stream())).not.toBe(original.prototype);
    expect(Object.getPrototypeOf(new Impl(undefined).stream())).toBe(original.prototype);
  });

  it("a statement of a stream step after its own await, outside connection.serve, is refused", async () => {
    const held = connection();
    const groups = new ServedGroups(held);
    class Impl {
      constructor(readonly connection: SqliteConnection) {}
      async *stream(): AsyncGenerator<string, void, undefined> {
        await Promise.resolve();
        yield "first";
        groups.assertServed();
      }
    }
    gatedSqliteImplementation(Impl, {}, (instance) =>
      instance instanceof Impl ? instance.connection : undefined,
    );
    const stream = new Impl(held).stream();
    expect((await stream.next()).value).toBe("first");
    await expect(stream.next()).rejects.toThrow(/after an await of it/);
  });
});

describe("#1356: the guard of the statements", () => {
  function guarded() {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE rows (row TEXT)");
    const owner = {};
    const attempt = new CleanAttempt(database);
    const guards = { mutex: new SqliteMutex(), owner, attempt, served: new ServedGroups(owner) };
    return { database, owner, attempt, guards, guard: guardedDatabase(database, guards) };
  }

  it("a statement after an await of its operation, outside a served group, is refused", async () => {
    const { guard, owner, guards } = guarded();
    await inSqliteOperation(owner, async () => {
      await Promise.resolve();
      expect(
        settle(() => {
          guard.exec("SELECT 1");
        }),
      ).toBeInstanceOf(Error);
      expect(settle(() => guard.prepare("SELECT 1").get())).toBeInstanceOf(Error);
      // preparing is no statement of its own, nor is any other call
      const statement = guard.prepare("SELECT 1 AS one");
      expect(
        settle(() => {
          statement.setReadBigInts(false);
        }),
      ).toBeUndefined();
      expect(settle(() => guard.location())).toBeUndefined();
      guards.served.served(() => {
        expect(
          settle(() => {
            guard.exec("SELECT 1");
          }),
        ).toBeUndefined();
        expect(statement.get()).toEqual({ one: 1 });
      });
    });
  });

  it.each([
    ["run", (statement: ReturnType<DatabaseSync["prepare"]>) => statement.run()],
    ["get", (statement: ReturnType<DatabaseSync["prepare"]>) => statement.get()],
    ["all", (statement: ReturnType<DatabaseSync["prepare"]>) => statement.all()],
    ["iterate", (statement: ReturnType<DatabaseSync["prepare"]>) => [...statement.iterate()]],
  ])("the write of %s takes the attempt's lock, once the attempt is running", (_name, execute) => {
    const { guard, database, attempt } = guarded();
    attempt.run(() => {
      const statement = guard.prepare("INSERT INTO rows VALUES ('x') RETURNING row");
      expect(database.isTransaction).toBe(false);
      execute(statement);
      expect(database.isTransaction).toBe(true);
    });
    expect(database.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 1 });
  });

  it("exec takes the lock for a write and none for a read, and a call that is no statement takes none", () => {
    const { guard, database, attempt } = guarded();
    attempt.run(() => {
      guard.exec("SELECT 1");
      expect(database.isTransaction).toBe(false);
      guard.prepare("INSERT INTO rows VALUES ('x')");
      expect(database.isTransaction).toBe(false);
      guard.exec("INSERT INTO rows VALUES ('x')");
      expect(database.isTransaction).toBe(true);
    });
  });

  it("a call whose first argument is no text is the driver's to refuse, not the guard's", () => {
    const { guard, attempt } = guarded();
    const exec: unknown = Reflect.get(guard, "exec");
    if (typeof exec !== "function") throw new Error("exec is a method");
    attempt.run(() => {
      expect(String(settle(() => Reflect.apply(exec, guard, [123])))).toMatch(/sql.*string/i);
    });
  });

  it("answers a guarded statement for prepare only, and a property as the driver has it", () => {
    const { guard, database } = guarded();
    const statement = guard.prepare("SELECT 1 AS one");
    expect(types.isProxy(statement)).toBe(true);
    expect(statement.sourceSQL).toBe("SELECT 1 AS one");
    expect(guard.isOpen).toBe(true);
    expect(guard.isTransaction).toBe(false);
    expect(guard.location()).toBeNull();
    const session = guard.createSession();
    expect(types.isProxy(session)).toBe(false);
    session.close();
    expect(types.isProxy(database.prepare("SELECT 1"))).toBe(false);
  });
});
