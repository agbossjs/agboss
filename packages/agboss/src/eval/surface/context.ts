import { nameOf } from "../../components/name-of.js";
import type { Class } from "../../components/injection.js";
import {
  functionSourceDigest,
  SurfaceError,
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
  /**
   * What a judge is in the workflow it is judged in (#871): its prompt rendered with that workflow's
   * `promptVariables` and the model identity its profile resolves to. None: the template and the
   * model as the judge declares them.
   */
  readonly judgeWorldOf?: (cls: Class) => JudgeWorld | undefined;
  /** The digest of an inline function (a hook, a predicate, a custom relation); default `functionSourceDigest`. */
  readonly functionDigest?: FunctionDigest;
}

/** A judge as the workflow and the profile it is judged in resolve it. */
export interface JudgeWorld {
  /** The criterion with `{{variables}}` filled in. */
  readonly renderedPrompt?: string;
  /** `modelIdentityDigest(…)` of the model it calls. */
  readonly modelIdentityDigest?: string;
}

/** A component by its declared name; a class no decorator describes by its own `name`. */
export function classIdOf(cls: abstract new (...args: never[]) => unknown): string {
  try {
    return nameOf(cls);
  } catch {
    return cls.name;
  }
}

/**
 * A class whose code RUNS in an evaluation (a sandbox stub, the code of the test's world, not the system under test): its name
 * and, where the context digests sources, its digest; one with no digest fails closed rather than being named only. A component
 * under test is its name alone (#1467, decision 123): a fix in it re-signs nothing.
 */
export function runnableClassOf(
  cls: Class,
  context: SurfaceContext,
): { readonly class: string; readonly source?: string } {
  const source = context.sourceDigestOf?.(cls);
  if (context.sourceDigestOf !== undefined && source === undefined)
    throw new SurfaceError({
      path: classIdOf(cls),
      reason: "the class has no source digest: its code would be left out of the surface",
    });
  return source === undefined ? { class: classIdOf(cls) } : { class: classIdOf(cls), source };
}

/** The canonical options of a context. */
export const canonicalOptionsOf = (context: SurfaceContext): CanonicalOptions => ({
  classId: classIdOf,
  functionDigest: context.functionDigest ?? functionSourceDigest,
});
