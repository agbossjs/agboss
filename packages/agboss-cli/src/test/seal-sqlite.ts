import type { Refuse, Surface } from "./sealed-error.js";

/**
 * `node:sqlite` in the proofs' process (#1625). Node's permission model does not cover its files (seen on Node 26: a
 * database is created outside the folder the process may write to), so only a database in memory is opened: the proofs'
 * own stores are such ones. SQL reaches files from there too, so a statement that names another database is refused.
 */

const IN_MEMORY = ":memory:";

/** SQL that opens or writes a file: `ATTACH`, `VACUUM … INTO`. A quoted text with the word is refused as well: fail closed. */
const REACHES_FILE = /\battach\b|\bvacuum\b[\s\S]*\binto\b/iu;

type Method = (this: unknown, ...args: unknown[]) => unknown;
type DatabaseClass = new (...args: unknown[]) => object;

/** Lets databases in memory alone be opened, and no statement of theirs reach a file. */
export function closeSqlite(sqlite: Surface, refuse: Refuse): void {
  const Database = sqlite.DatabaseSync as DatabaseClass;
  const methods = Database.prototype as Surface;
  for (const name of ["exec", "prepare"]) {
    const run = methods[name] as Method;
    methods[name] = function checked(this: unknown, ...args: unknown[]): unknown {
      const [sql] = args;
      if (typeof sql === "string" && REACHES_FILE.test(sql))
        throw refuse("node:sqlite statement that opens a file");
      return run.apply(this, args);
    };
  }
  // a tag store prepares its statements itself, past `prepare`; an extension is native code
  for (const name of ["createTagStore", "enableLoadExtension", "loadExtension"])
    if (typeof methods[name] === "function")
      methods[name] = (): never => {
        throw refuse(`node:sqlite ${name}`);
      };
  const inMemory = new Proxy(Database, {
    construct(target, args: unknown[], made): object {
      if (args[0] !== IN_MEMORY) throw refuse(`node:sqlite DatabaseSync ${String(args[0])}`);
      return Reflect.construct(target, args, made) as object;
    },
  });
  methods.constructor = inMemory;
  sqlite.DatabaseSync = inMemory;
  sqlite.backup = (_from: unknown, path: unknown): never => {
    throw refuse(`node:sqlite backup ${String(path)}`);
  };
}
