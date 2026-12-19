import { createHash } from "node:crypto";
import { ScaffoldUsageError } from "../scaffold/errors.js";
import type { OperationModel } from "../scaffold/openapi-spec.js";

/**
 * What a generated OpenAPI client remembers of its document (#1625): one comment line at the top of
 * `<name>-api.service.ts`, `// @agboss-openapi {…}`, with the document it was made from, its digest and each
 * operation's tool with a digest of what was generated for it. `agboss generate openapi <name> --sync` reads it to
 * tell the operations the document added, changed and dropped since.
 */

export interface Provenance {
  readonly version: 1;
  /** The `--url` the client was generated from: a project file or a URL. */
  readonly source: string;
  readonly specSha256: string;
  /** The `--operations` the client was limited to, as given; absent for every operation. */
  readonly only?: string;
  /** The `--timeout` and `--auth` the client was made with, when they were not the defaults: a sync keeps them. */
  readonly timeout?: string;
  readonly auth?: string;
  readonly operations: readonly { readonly name: string; readonly sha256: string }[];
}

/** What a tool's name is (`get-pet-tool`): it becomes a file name, so nothing but this is read from the line. */
export const TOOL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*-tool$/u;

const LINE = /^\/\/ @agboss-openapi (\{.*\})\s*$/m;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The digest of what is generated for an operation: its model, DTO classes and all. */
export const operationDigest = (op: OperationModel): string => sha256(JSON.stringify(op));

export const specDigest = (document: unknown): string => sha256(JSON.stringify(document));

/** The comment line of `provenance`. */
export const provenanceLine = (provenance: Provenance): string =>
  `// @agboss-openapi ${JSON.stringify(provenance)}`;

/** The line's JSON, when it reads as a version 1 provenance (names not yet checked). */
function readLine(found: string): Provenance | undefined {
  try {
    const parsed = JSON.parse(found) as { version?: unknown; operations?: unknown };
    return parsed.version === 1 && Array.isArray(parsed.operations)
      ? (parsed as Provenance)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The provenance a service file holds; `undefined` when it holds none (or one that does not read). A tool name that is
 * no tool name is a typed error: the names become the paths `--sync` deletes, so nothing is synced on a doubtful one.
 */
export function provenanceOf(text: string): Provenance | undefined {
  const found = LINE.exec(text)?.[1];
  const provenance = found === undefined ? undefined : readLine(found);
  const bad = provenance?.operations.find(
    (one) => typeof (one as { name?: unknown }).name !== "string" || !TOOL_NAME.test(one.name),
  );
  if (bad !== undefined)
    throw new ScaffoldUsageError(
      `the @agboss-openapi line names an operation ${JSON.stringify(bad.name)}, which is no tool name (like get-pet-tool): it would name a file to delete, so nothing is synced`,
    );
  return provenance;
}

/** The provenance of a generation: its source, document and operations. */
export function provenanceFor(
  source: string,
  document: unknown,
  operations: readonly OperationModel[],
  only: string | undefined,
  made: { readonly timeout?: string | undefined; readonly auth?: string | undefined } = {},
): Provenance {
  return {
    version: 1,
    source,
    specSha256: specDigest(document),
    ...(only === undefined ? {} : { only }),
    ...(made.timeout === undefined ? {} : { timeout: made.timeout }),
    ...(made.auth === undefined || made.auth === "auto" ? {} : { auth: made.auth }),
    operations: operations.map((op) => ({
      name: `${op.names.kebab}-tool`,
      sha256: operationDigest(op),
    })),
  };
}

/** The operations of a document set against the provenance of the client: added, updated and removed tool names. */
export function diffOf(
  before: Provenance,
  now: Provenance,
): { readonly added: string[]; readonly updated: string[]; readonly removed: string[] } {
  const was = new Map(before.operations.map((one) => [one.name, one.sha256] as const));
  const is = new Map(now.operations.map((one) => [one.name, one.sha256] as const));
  return {
    added: [...is.keys()].filter((name) => !was.has(name)),
    updated: [...is]
      .filter(([name, sha]) => was.has(name) && was.get(name) !== sha)
      .map(([name]) => name),
    removed: [...was.keys()].filter((name) => !is.has(name)),
  };
}
