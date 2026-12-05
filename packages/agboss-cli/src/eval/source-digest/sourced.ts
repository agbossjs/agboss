import { SurfaceKind, type Surface } from "@agboss/core/internal";
import { CliError } from "../../cli/errors.js";
import { sourceDigestOf, type SourceProblem, type StaticDigests } from "./types.js";

/** The kinds of item a signature binds a source digest to (#1467): the ones that are TypeScript. The others are data already. */
const SOURCED: ReadonlySet<string> = new Set<string>([
  SurfaceKind.Case,
  SurfaceKind.SuitePolicy,
  SurfaceKind.Judge,
]);

export const isSourced = (kind: string): boolean => SOURCED.has(kind);

/** The surfaces with the source digest of each item that has one; an item the analyzer has no digest for is left as it is. */
export const withSourceDigests = (
  surfaces: readonly Surface[],
  digests: StaticDigests,
): readonly Surface[] =>
  surfaces.map((one) => {
    const digest = isSourced(one.kind) ? sourceDigestOf(digests, one.itemId) : undefined;
    return digest === undefined ? one : { ...one, sourceDigest: digest };
  });

/** What the analyzer could not vouch for, in one text. */
export const problemsText = (problems: readonly SourceProblem[]): string =>
  problems.map((one) => `${one.file}: ${one.message}`).join("; ");

/**
 * The source digest to sign with an item, or the refusal: an item of those kinds whose digest the analyzer cannot compute is not
 * signed (a signature would bind nothing the gate of a pull request can check).
 */
export function signedSourceOf(
  surface: Surface,
  problems: readonly SourceProblem[],
): { readonly sourceDigest?: string } {
  if (!isSourced(surface.kind)) return {};
  if (surface.sourceDigest !== undefined) return { sourceDigest: surface.sourceDigest };
  throw new CliError(
    "language",
    "eval.source-digest-incomplete",
    `${surface.itemId} has no source digest, so it is not signed: ${problems.length === 0 ? "the analyzer found no such item in the project's suite files" : problemsText(problems)}`,
  );
}
