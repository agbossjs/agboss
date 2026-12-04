import type ts from "typescript";
import type { EntryKind } from "./closure-entry.js";

/** The shapes of a closure (#997) and of its walk; `closure.ts` walks, this file only says what comes out. */

/** One top-level declaration of a closure; `via` says how it got in. */
export interface ClosureEntry {
  readonly file: string;
  /** The declared name; the names of a `const a, b` joined by a comma; `default` for `export default <expression>`. */
  readonly name: string;
  readonly kind: EntryKind;
  readonly via: "root" | "reference" | "module" | "toplevel";
  readonly statement: ts.Statement;
}

/** The closure of one declaration. */
export interface Closure {
  readonly root: ClosureEntry;
  /** Every entry, the root included, in the canonical order (decision 80 of #1453): declarations as the walk met them from the root, then top-level code file by file in source order. */
  readonly entries: readonly ClosureEntry[];
  /** The files the entries are in, sorted. */
  readonly files: readonly string[];
  /** False when the closure may miss code or hold what no digest can vouch for: `reasons` says why. */
  readonly complete: boolean;
  /** Why the closure is not complete, in the order met, each once: a dynamic import with a computed argument, a resolution the runtime may not share, a component used as more than a name… */
  readonly reasons: readonly string[];
  /** What the closure's code takes from outside the project, sorted: `module#name` (`got#default`, `fs/promises#readFile`). */
  readonly externals: readonly string[];
  /** The components the walk met and did not enter (`opaque` of the options), by their markers, sorted. */
  readonly opaque: readonly string[];
}

/** The closure of several nodes that are no top-level statement (a case in an array): the entries they reach. */
export type NodesClosure = Omit<Closure, "root">;

/** How a closure is walked. */
export interface ClosureOptions {
  /**
   * A statement the walk enters but does not look inside: it is an entry of the closure, and what it
   * refers to is not followed — another component, whose own closure is its own (#1460). The root is never a boundary.
   */
  readonly boundary?: (statement: ts.Statement) => boolean;
  /**
   * A statement the walk does not enter at all (the sourceDigest of #1467): it is not an entry, its body is not part of the text,
   * its file's top-level code is not brought in, and what it refers to is not followed — only the marker this returns is noted
   * (`component:Agent:Refunds`). A statement it returns nothing for is walked as usual. The root is never opaque.
   */
  readonly opaque?: (statement: ts.Statement) => string | undefined;
  /**
   * Whether an identifier that names an opaque component may stand where it stands (a bare class in a slot of a suite or a case: a
   * `start`, an `agent`, the `judges`). A component's body is not in the text, so what code does with a member of it
   * (`Tool.validate(x)`, `Agent.EXPECTED`) is not either: that use makes the closure incomplete.
   */
  readonly opaqueUse?: (identifier: ts.Identifier) => boolean;
  /**
   * Enter every file of the walk whole (#1467): all of its statements — a variable's initialiser, a class with a static block or a
   * decorator, an enum, a namespace run when the file loads, whether or not a name of them is used — and every module it loads
   * (`export … from`, an import nothing uses), not only the declarations that are reached. `leave` names the statements of the
   * file that are another item's own text (the suites' classes).
   */
  readonly wholeFiles?: { readonly leave?: (statement: ts.Statement) => boolean };
}
