import { createHash } from "node:crypto";

import { freeVariablesOf } from "./free-variables.js";

/**
 * The canonical form of a protected surface (#1466, ADR-0038): one byte string per meaning, the
 * same on every platform and in every release that keeps `SURFACE_FORMAT_VERSION`. A hash of it is
 * the hash of the meaning, never of a file's bytes — key order, formatting, line endings, the
 * normalisation form of a text and the order of a set change nothing; a value, a name or a code
 * digest does. A value the form cannot say (`NaN`, a symbol, a cycle) fails closed: it is never
 * hashed as `null`.
 */

/** The version of the canonical form; every surface carries it, so a change of the form is a new version, not a silent new hash. */
export const SURFACE_FORMAT_VERSION = 1;

/** A value that cannot be put into the canonical form; its message names the path, never the value. */
export class SurfaceError extends Error {
  static readonly code = "eval.surface-uncanonical" as const;
  readonly code = SurfaceError.code;
  /** Where in the surface the value is. */
  readonly path: string;
  /** What about it has no canonical form. */
  readonly reason: string;
  constructor(options: {
    readonly path: string;
    readonly reason: string;
    readonly cause?: unknown;
  }) {
    super(
      `[${SurfaceError.code}] ${options.path === "" ? "(root)" : options.path}: ${options.reason}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "SurfaceError";
    this.path = options.path;
    this.reason = options.reason;
  }
}

/** How a function (a hook, a predicate, a stub) is put into the form: by the digest of its source. */
export type FunctionDigest = (fn: (...args: never[]) => unknown) => string;

/** What a canonical form reads besides the value. */
export interface CanonicalOptions {
  /** The digest of a function's source; default `functionSourceDigest`. */
  readonly functionDigest?: FunctionDigest;
  /** How a class (a component) is named; default its `name`. A class is a name, not its code: the code is a source digest. */
  readonly classId?: (cls: abstract new (...args: never[]) => unknown) => string;
}

/** The hex SHA-256 of a text. */
export const sha256Hex = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

/** A text in canonical form: NFC, and `\n` for every line ending. */
const textOf = (value: string): string => value.normalize("NFC").replace(/\r\n?/g, "\n");

const isClass = (fn: (...args: never[]) => unknown): boolean => /^class[\s{]/.test(String(fn));

/**
 * The digest of a function's source as the loader emitted it. The loader (esbuild under `tsx` and
 * `vitest`) prints a function from its syntax tree — comments gone, spacing its own — so reformatting a
 * file does not change this text, and no hand-written comment stripper (which a regex literal can fool)
 * is needed. Line endings are the one thing a platform can still change in it, so they are normalised. It is the grain of one hook or predicate written inline in a case; the shared source analyzer
 * (the CLI's `componentDigestsOf`) is the digest of a whole component with its closure.
 */
export const functionSourceDigest = (fn: (...args: never[]) => unknown): string =>
  sha256Hex(String(fn).replace(/\r\n?/g, "\n"));

/** The state of one encoding: what is being walked (for cycles) and how classes and functions are named. */
interface Walk {
  readonly seen: Set<object>;
  readonly options: Required<CanonicalOptions>;
}

/**
 * What stands between a map entry's key and its value in the text the entries are sorted by: no text of the
 * form holds a raw `\u0000` (JSON writes it as the six characters of its escape), so a key sorts before every longer key it starts.
 */
const ENTRY_SEPARATOR = "\u0000";

/** A value that is no object: a text, a number, a flag, a bigint; `undefined` is absent. */
function encodeScalar(value: unknown, path: string): unknown {
  switch (typeof value) {
    case "string":
      return textOf(value);
    case "number":
      if (!Number.isFinite(value))
        throw new SurfaceError({ path: path, reason: "a number that is not finite" });
      // `-0` and `0` are one text: `JSON.stringify` writes both as `0`
      return value;
    case "bigint":
      return { $bigint: value.toString() };
    case "symbol":
      throw new SurfaceError({ path: path, reason: "a symbol has no canonical form" });
    default:
      return value;
  }
}

function encode(value: unknown, path: string, walk: Walk): unknown {
  if (typeof value === "function") {
    const fn = value as (...args: never[]) => unknown;
    // a native or bound function prints as `[native code]`: its behaviour is not in its text
    if (String(fn).includes("[native code]"))
      throw new SurfaceError({
        path: path,
        reason: "a native or bound function has no source to digest",
      });
    if (isClass(fn)) return { $class: walk.options.classId(fn as never) };
    // the text of an inline function does not hold what its free names hold (a closure constant, an import):
    // with the source digest alone, a change of that value is invisible, so such a function fails closed
    // (a digest that follows the closure — the analyzer's — is passed as `functionDigest`)
    if (walk.options.functionDigest === functionSourceDigest) {
      const free = freeVariablesOf(String(fn));
      if (free.length > 0)
        throw new SurfaceError({
          path: path,
          reason: `a function that reads ${free.slice(0, 3).join(", ")}${free.length > 3 ? ", …" : ""} from outside itself: its source does not say what they hold`,
        });
    }
    return { $fn: walk.options.functionDigest(fn) };
  }
  if (value === null || typeof value !== "object") return encodeScalar(value, path);
  if (walk.seen.has(value)) throw new SurfaceError({ path: path, reason: "a cycle" });
  walk.seen.add(value);
  try {
    return encodeObject(value, path, walk);
  } finally {
    walk.seen.delete(value);
  }
}

/** An element as its canonical text and the encoding it was made of. */
const textedOf = (value: unknown, path: string, walk: Walk): string =>
  JSON.stringify(encode(value, path, walk) ?? null);

/** A set by its sorted members, a map by its sorted entries. */
function encodeCollection(
  object: Set<unknown> | Map<unknown, unknown>,
  path: string,
  walk: Walk,
): unknown {
  if (object instanceof Set)
    return {
      $set: [...object]
        .map((one) => textedOf(one, `${path}{}`, walk))
        .sort()
        .map((one) => JSON.parse(one) as unknown),
    };
  // sorted as texts, by key and then by value: equal keys of different values come in one order, whatever was put in first
  const entries = [...object.entries()]
    .map(
      ([key, one]) =>
        `${textedOf(key, `${path}<key>`, walk)}${ENTRY_SEPARATOR}${textedOf(one, `${path}<value>`, walk)}`,
    )
    .sort();
  return {
    $map: entries.map((entry) => {
      const at = entry.indexOf(ENTRY_SEPARATOR);
      return [
        JSON.parse(entry.slice(0, at)) as unknown,
        JSON.parse(entry.slice(at + 1)) as unknown,
      ];
    }),
  };
}

/** The data types the form has an encoding of its own for; undefined for any other object. */
function encodeSpecial(object: object, path: string, walk: Walk): unknown {
  if (object instanceof Date) {
    if (Number.isNaN(object.getTime()))
      throw new SurfaceError({ path: path, reason: "an invalid date" });
    return { $date: object.toISOString() };
  }
  if (object instanceof Uint8Array) return { $bytes: Buffer.from(object).toString("hex") };
  if (Array.isArray(object))
    return object.map((one, at) => encode(one, `${path}[${String(at)}]`, walk) ?? null);
  if (object instanceof Set || object instanceof Map) return encodeCollection(object, path, walk);
  return undefined;
}

function encodeObject(object: object, path: string, walk: Walk): unknown {
  const special = encodeSpecial(object, path, walk);
  if (special !== undefined) return special;
  const proto: unknown = Object.getPrototypeOf(object);
  if (proto !== Object.prototype && proto !== null)
    throw new SurfaceError({
      path: path,
      reason: "an object with a prototype of its own (a class instance) is not plain data",
    });
  // no prototype: a key `__proto__` is a key like any other, never the prototype setter
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(object).sort()) {
    const one = encode((object as Record<string, unknown>)[key], `${path}.${key}`, walk);
    if (one === undefined) continue;
    // a user key starting with `$` is escaped, so it never reads as one of the tagged encodings
    const name = key.startsWith("$") ? `$${textOf(key)}` : textOf(key);
    // two keys that are one text once normalised would leave one of them out of the surface
    if (Object.hasOwn(out, name))
      throw new SurfaceError({
        path: `${path}.${key}`,
        reason: "two keys that are the same text once normalised",
      });
    out[name] = one;
  }
  return out;
}

/** The canonical text of a value: sorted keys, no `undefined`, texts and numbers normalised, a set by its sorted members. */
export function canonicalJson(value: unknown, options: CanonicalOptions = {}): string {
  const walk: Walk = {
    seen: new Set(),
    options: {
      functionDigest: options.functionDigest ?? functionSourceDigest,
      classId: options.classId ?? ((cls) => cls.name),
    },
  };
  return JSON.stringify(encode(value, "", walk) ?? null);
}

/** The hex SHA-256 of a value's canonical text. */
export const canonicalDigest = (value: unknown, options: CanonicalOptions = {}): string =>
  sha256Hex(canonicalJson(value, options));

/** A copy of an object with one key left out. */
export const withoutKey = <T extends object>(value: T, key: string): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as Partial<T>;
