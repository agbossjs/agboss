import { sha256Hex } from "../trust/canonical.js";

/**
 * A configuration value as plain data a manifest can hash (#1461): a function by the digest of its source, a
 * class instance by its constructor's name and its own fields, a map or a set by its sorted members. A field
 * that holds a credential is never read: only that it is set. A reference (`{ variable }`) is data and stays,
 * so a manifest says which variable a value comes from and never what it holds.
 */

const CREDENTIAL_KEY =
  /(secret|password|passphrase|authorization|bearer|api[-_]?key|^token$|access[-_]?token)/i;

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** A set or a map as sorted members, so its insertion order is no part of the data. */
function plainCollection(
  value: Set<unknown> | Map<unknown, unknown>,
  parents: Set<object>,
): unknown {
  const member = (one: unknown): string => JSON.stringify(plain(one, parents) ?? null);
  const sorted = (texts: string[]): unknown[] =>
    texts.sort(byText).map((text) => JSON.parse(text) as unknown);
  return value instanceof Set
    ? { $set: sorted([...value].map(member)) }
    : {
        $map: sorted(
          [...value.entries()].map(([key, one]) =>
            JSON.stringify([JSON.parse(member(key)), JSON.parse(member(one))]),
          ),
        ),
      };
}

/** An object's fields in key order, a credential's as "set"; a class instance names its constructor. */
function plainFields(value: object, parents: Set<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    out.$type = (value as { constructor?: { name?: string } }).constructor?.name ?? "";
  for (const key of Object.keys(value).sort(byText)) {
    const one = (value as Record<string, unknown>)[key];
    if (one !== undefined)
      out[key] = CREDENTIAL_KEY.test(key) ? { $set: true } : plain(one, parents);
  }
  return out;
}

function plainObject(value: object, parents: Set<object>): unknown {
  if (Array.isArray(value)) return value.map((one) => plain(one, parents) ?? null);
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Set || value instanceof Map) return plainCollection(value, parents);
  return plainFields(value, parents);
}

function plain(value: unknown, parents: Set<object>): unknown {
  switch (typeof value) {
    case "undefined":
      return undefined;
    case "bigint":
      return { $bigint: value.toString() };
    case "symbol":
      return { $symbol: value.description ?? "" };
    case "function":
      return { $fn: sha256Hex(String(value)) };
    case "object":
      break;
    default:
      return value;
  }
  if (value === null) return null;
  if (parents.has(value)) return { $cycle: true };
  parents.add(value);
  try {
    return plainObject(value, parents);
  } finally {
    parents.delete(value);
  }
}

/** The plain data of a configuration value, ready for `canonicalDigest`; never a credential's value. */
export const plainDataOf = (value: unknown): unknown => plain(value, new Set()) ?? null;
