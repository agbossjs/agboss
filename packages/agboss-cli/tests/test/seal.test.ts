/**
 * #1625 (review of #1810, B2) — the seal on stand-ins of Node's modules: this process is never sealed. What it does to the
 * real ones, in a process of its own, is `sealed-proofs.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { addressOf, sealProcess, SealedError, type Surface } from "../../src/test/seal.js";

/** A class whose methods all answer "real". */
function classOf(
  ...methods: string[]
): { prototype: Surface } & (new (...args: unknown[]) => Surface) {
  class Real {
    readonly args: readonly unknown[];
    constructor(...args: unknown[]) {
      this.args = args;
    }
  }
  for (const name of methods) Object.defineProperty(Real.prototype, name, standIn);
  return Real as unknown as { prototype: Surface } & (new (...args: unknown[]) => Surface);
}
const standIn = { value: () => "real", writable: true, configurable: true };
const functions = (...names: string[]): Surface =>
  Object.fromEntries(names.map((name) => [name, () => "real"]));

function sealed() {
  const lookups = (): Surface => {
    const Base = classOf("resolve4", "cancel");
    class Resolver extends Base {}
    Object.defineProperty(Resolver.prototype, "resolveTxt", standIn);
    return {
      ...functions("lookup", "lookupService", "resolve", "reverse", "getServers"),
      Resolver,
    };
  };
  const modules: Record<string, Surface> = {
    "node:net": { Socket: classOf("connect"), Server: classOf("listen", "close") },
    "node:dgram": { Socket: classOf("bind", "connect", "send", "close") },
    "node:dns": { ...lookups(), promises: lookups() },
    "node:child_process": {
      ...functions("exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"),
      ChildProcess: classOf("spawn", "kill"),
    },
    "node:worker_threads": { ...functions("Worker"), isMainThread: true },
    "node:sqlite": {
      DatabaseSync: classOf("exec", "prepare", "close", "createTagStore", "loadExtension"),
      backup: () => "real",
    },
    "node:inspector": functions("open", "url"),
  };
  const kill = vi.fn((): true => true);
  const self = { pid: 7, kill, execve: () => "real" };
  const attempts: SealedError[] = [];
  sealProcess((refusal) => attempts.push(refusal), {
    load: (name) => modules[name] ?? {},
    process: self,
  });
  return { modules, self, kill, attempts };
}
type Callable = (...args: unknown[]) => unknown;
const at = (surface: unknown, name: string): Callable => (surface as Surface)[name] as Callable;
const prototypeOf = (surface: Surface | undefined, name: string): Surface =>
  (surface?.[name] as { prototype: Surface }).prototype;

describe("what the seal refuses", () => {
  it("names where a connection goes", () => {
    expect(addressOf([5432, "db"])).toBe("db:5432");
    expect(addressOf(["5432"])).toBe("localhost:5432");
    expect(addressOf(["/run/db.sock"])).toBe("/run/db.sock");
    expect(addressOf([{ port: 1, host: "db" }])).toBe("db:1");
    expect(addressOf([{ port: 1 }])).toBe("localhost:1");
    expect(addressOf([{ path: "/run/db.sock" }])).toBe("/run/db.sock");
    expect(addressOf([[{ port: 1, host: "db" }, null]])).toBe("db:1");
  });

  it("a socket is destroyed with the refusal, as one whose peer is away", () => {
    const { modules, attempts } = sealed();
    const destroy = vi.fn();
    const socket = { destroy };

    const answer = at(prototypeOf(modules["node:net"], "Socket"), "connect").call(socket, 1, "db");

    expect(answer).toBe(socket);
    expect(destroy).toHaveBeenCalledExactlyOnceWith(attempts[0]);
    expect(attempts[0]).toMatchObject({
      name: "SealedError",
      code: "proof.sealed",
      attempt: "connect to db:1",
      message:
        "connect to db:1: refused, a proof with no test reaches nothing outside its own process",
    });
  });

  it("every other way out throws the refusal and is told; what leads nowhere still works", () => {
    const { modules, attempts, self } = sealed();
    const dns = modules["node:dns"];
    const promises = dns?.promises as Surface;
    const children = modules["node:child_process"];
    const ways: readonly (readonly [string, unknown, string])[] = [
      ["listen on a port", prototypeOf(modules["node:net"], "Server"), "listen"],
      ...["bind", "connect", "send"].map(
        (name) => [`UDP ${name}`, prototypeOf(modules["node:dgram"], "Socket"), name] as const,
      ),
      ...[dns, promises].flatMap((lookups) => [
        ...["lookup", "lookupService", "resolve", "reverse"].map(
          (name) => ["look up x", lookups, name] as const,
        ),
        ...["resolve4", "resolveTxt"].map(
          (name) => ["look up x", prototypeOf(lookups, "Resolver"), name] as const,
        ),
      ]),
      ...["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"].map(
        (name) => [`${name} x`, children, name] as const,
      ),
      ["start a process", prototypeOf(children, "ChildProcess"), "spawn"],
      ["start a worker thread", modules["node:worker_threads"], "Worker"],
      ["open the inspector", modules["node:inspector"], "open"],
      ["replace the process", self, "execve"],
    ];

    for (const [attempt, surface, name] of ways) {
      expect(() => at(surface, name)("x"), `${attempt} (${name})`).toThrow(SealedError);
      expect(attempts.at(-1)?.attempt).toBe(attempt);
    }
    expect(attempts).toHaveLength(ways.length);
    for (const [surface, name] of [
      [prototypeOf(modules["node:net"], "Server"), "close"],
      [prototypeOf(modules["node:dgram"], "Socket"), "close"],
      [dns, "getServers"],
      [prototypeOf(dns, "Resolver"), "cancel"],
      [prototypeOf(children, "ChildProcess"), "kill"],
      [modules["node:inspector"], "url"],
    ] as const)
      expect(at(surface, name)()).toBe("real");
    expect(attempts).toHaveLength(ways.length);
  });

  it("a signal goes to this process only", () => {
    const { self, kill, attempts } = sealed();

    expect(at(self, "kill")(7, "SIGTERM")).toBe(true);
    expect(kill).toHaveBeenCalledExactlyOnceWith(7, "SIGTERM");
    expect(() => at(self, "kill")(8, 0)).toThrow("signal the process 8: refused");
    expect(kill).toHaveBeenCalledOnce();
    expect(attempts).toHaveLength(1);
  });
});

describe("node:sqlite", () => {
  const databaseOf = () => {
    const { modules, attempts } = sealed();
    const sqlite = modules["node:sqlite"] ?? {};
    const Database = sqlite.DatabaseSync as new (...args: unknown[]) => Surface;
    return { sqlite, Database, attempts };
  };

  it("opens a database in memory, no file, and nothing through its constructor", () => {
    const { Database, sqlite, attempts } = databaseOf();

    const db = new Database(":memory:", { readOnly: false });

    expect(db).toBeInstanceOf(Database);
    expect(db.args).toEqual([":memory:", { readOnly: false }]);
    for (const path of ["/data/production.db", "", "file:x?mode=memory", undefined])
      expect(() => new Database(path)).toThrow(`node:sqlite DatabaseSync ${String(path)}: refused`);
    const Again = db.constructor as unknown as typeof Database;
    expect(() => new Again("/data/x.db")).toThrow(SealedError);
    expect(() => at(sqlite, "backup")(db, "/data/copy.db")).toThrow(
      "node:sqlite backup /data/copy.db: refused",
    );
    expect(attempts).toHaveLength(6);
  });

  it("a subclass of it is held to the same", () => {
    const { Database } = databaseOf();
    class Own extends Database {}

    expect(new Own(":memory:")).toBeInstanceOf(Own);
    expect(() => new Own("/data/x.db")).toThrow(SealedError);
  });

  it("a statement that reaches a file is refused, any other runs", () => {
    const { Database, attempts } = databaseOf();
    const db = new Database(":memory:");

    for (const sql of [
      "ATTACH '/data/x.db' AS x",
      "select 1; attach/**/'/data/x.db' as x",
      "VACUUM INTO '/data/x.db'",
      "vacuum main\ninto '/data/x.db'",
    ])
      for (const method of ["exec", "prepare"])
        expect(() => at(db, method).call(db, sql), sql).toThrow(
          "node:sqlite statement that opens a file: refused",
        );
    expect(attempts).toHaveLength(8);
    for (const sql of [
      "VACUUM",
      "select attach_id from attached",
      "insert into vacuum_log values (1)",
    ])
      expect(at(db, "exec").call(db, sql)).toBe("real");
    expect(at(db, "close").call(db)).toBe("real");
    expect(attempts).toHaveLength(8);
  });

  it("a tag store and an extension go past the statements read: both refused", () => {
    const { Database, attempts } = databaseOf();
    const db = new Database(":memory:");

    expect(() => at(db, "createTagStore")()).toThrow("node:sqlite createTagStore: refused");
    expect(() => at(db, "loadExtension")("x")).toThrow("node:sqlite loadExtension: refused");
    expect(attempts).toHaveLength(2);
    // Node 22 has neither of some: nothing is added
    expect(db.enableLoadExtension).toBeUndefined();
  });
});
