import { nameOf } from "../../components/name-of.js";
import type { Class } from "../../components/injection.js";
import {
  functionSourceDigest,
  type CanonicalOptions,
  type FunctionDigest,
} from "../../trust/canonical.js";

/**
 * What the surfaces of a project need besides the declarations (#1466): how a class and a function are
 * digested. The CLI hands in the digest of a component's source with its closure (the shared analyzer,
 * #997); without one a class is its name and a function the digest of its emitted text.
 */
export interface SurfaceContext {
  /**
   * The digest of the source of a class — a code judge, a `Mock` stub, a tool invariant's tool — with
   * the closure of the project symbols it uses. None: such a class is named only.
   */
  readonly sourceDigestOf?: (cls: Class) => string | undefined;
  /** The digest of an inline function (a hook, a predicate, a custom relation); default `functionSourceDigest`. */
  readonly functionDigest?: FunctionDigest;
}

/** A component by its declared name; a class no decorator describes by its own `name`. */
export function classIdOf(cls: abstract new (...args: never[]) => unknown): string {
  try {
    return nameOf(cls);
  } catch {
    return cls.name;
  }
}

/** The canonical options of a context. */
export const canonicalOptionsOf = (context: SurfaceContext): CanonicalOptions => ({
  classId: classIdOf,
  functionDigest: context.functionDigest ?? functionSourceDigest,
});

/** A class as a name and, where the context knows it, the digest of its source. */
export const classPartOf = (cls: Class, context: SurfaceContext): unknown => {
  const source = context.sourceDigestOf?.(cls);
  return source === undefined ? cls : { class: cls, source };
};
