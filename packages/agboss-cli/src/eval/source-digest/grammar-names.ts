/** The names the grammar of the declarative subset (#1467, Decision 125) lets a closure use: reserved keys, safe globals, pure methods. */

/** The names no object may be keyed by or read through: the way to the prototype chain and, by it, to `Function`. */
export const RESERVED: ReadonlySet<string | undefined> = new Set([
  "constructor",
  "__proto__",
  "prototype",
]);

/** What of a global a closure may use, and how: a member of the listed ones, a call, a `new`, a bare value. */
export interface GlobalUse {
  readonly members?: ReadonlySet<string> | "*";
  readonly call?: true;
  readonly new?: true;
  readonly value?: true;
}

/** The safe globals: pure, deterministic, none of them reaches a file, the network, the process or code made of a string. */
export const GLOBALS: Readonly<Record<string, GlobalUse>> = {
  undefined: { value: true },
  NaN: { value: true },
  Infinity: { value: true },
  JSON: { members: new Set(["stringify", "parse"]) },
  Math: { members: "*" },
  Number: { members: "*", call: true, value: true },
  String: { members: new Set(["fromCharCode"]), call: true, value: true },
  Boolean: { call: true, value: true },
  Array: { members: new Set(["isArray", "from", "of"]) },
  Object: { members: new Set(["keys", "values", "entries", "fromEntries", "freeze"]) },
  Map: { new: true },
  Set: { new: true },
  Error: { new: true },
  TypeError: { new: true },
  RangeError: { new: true },
};

/** The methods a value may be called with: they change nothing of the value and reach nothing outside it. */
export const PURE_METHODS: ReadonlySet<string> = new Set([
  "map",
  "filter",
  "flatMap",
  "find",
  "findIndex",
  "findLast",
  "some",
  "every",
  "reduce",
  "join",
  "slice",
  "concat",
  "includes",
  "indexOf",
  "lastIndexOf",
  "at",
  "flat",
  "keys",
  "values",
  "entries",
  "toSorted",
  "toReversed",
  "startsWith",
  "endsWith",
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "split",
  "padStart",
  "padEnd",
  "repeat",
  "replace",
  "replaceAll",
  "match",
  "test",
  "localeCompare",
  "toFixed",
  "toString",
  "charAt",
  "substring",
  "has",
  "get",
]);
