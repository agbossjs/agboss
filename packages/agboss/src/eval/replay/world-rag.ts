import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { ragMeta, retrievalOf } from "../../components/rag.js";
import { declaresRetrieval } from "../../rag/retrieval-policy.js";

/** What a replay reads of a class's declaration and of a knowledge base's data (#863 PR B). */

/** The options a class was declared with: a flow component's (an `@Agent`, a `@Router`, a `@Workflow`), else its component record's. */
export const metaOf = (cls: Class): Readonly<Record<string, unknown>> => {
  const declaration = declarationOf(cls);
  if (declaration !== undefined) return Object.fromEntries(Object.entries(declaration.options));
  const meta = componentOf(cls)?.meta;
  return meta === undefined ? {} : Object.fromEntries(Object.entries(meta));
};

/** A method of an instance by name, called with no arguments; `undefined` when it is not one. */
async function callOf(source: object, name: string): Promise<unknown> {
  const method: unknown = Reflect.get(source, name);
  return typeof method === "function" ? Reflect.apply(method, source, []) : undefined;
}

/** The fingerprint of a source's data, read from an instance made with no dependencies and closed after; `undefined` when it has none. */
async function fingerprintOf(rag: Class): Promise<string | undefined> {
  const made: unknown = Reflect.construct(rag, []);
  if (typeof made !== "object" || made === null) return undefined;
  try {
    const found = await callOf(made, "fingerprint");
    return typeof found === "string" ? found : undefined;
  } finally {
    await callOf(made, "onDestroy");
  }
}

/** `fingerprintOf`, where building the source fails or it has dependencies to inject: none. */
async function safeFingerprintOf(rag: Class, deps: unknown): Promise<string | undefined> {
  if (Array.isArray(deps) && deps.length > 0) return undefined;
  try {
    return await fingerprintOf(rag);
  } catch {
    return undefined;
  }
}

/**
 * The identity of a knowledge base's data (decision 34): its `@Rag({ version })` and, when its source has one, its
 * `fingerprint()` — and, when it declares one, its resolved retrieval (#1551). A source with neither a version nor a
 * fingerprint is `undefined`.
 */
export async function ragIdentityOf(rag: Class): Promise<string | undefined> {
  const meta = metaOf(rag);
  const version =
    typeof meta.version === "string" && meta.version !== "" ? meta.version : undefined;
  const fingerprint = await safeFingerprintOf(rag, meta.deps);
  if (version === undefined && fingerprint === undefined) return undefined;
  const identity = { version: version ?? null, fingerprint: fingerprint ?? null };
  // #1551: how it retrieves is part of what it answers — a retrieval changed is another data dependency
  if (componentOf(rag)?.kind !== "rag" || !declaresRetrieval(ragMeta(rag)))
    return canonicalDigest(identity);
  return canonicalDigest({ ...identity, retrieval: retrievalOf(rag) });
}
