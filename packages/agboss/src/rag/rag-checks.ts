import type { Class } from "../components/injection.js";
import { requireComponent } from "../components/metadata.js";
import { checkRerankings } from "./rerank-checks.js";
import { checkScopes } from "./scope-checks.js";
import { checkEmbeddings } from "./embedding-checks.js";
import { checkEmptyChecks } from "./empty-index-checks.js";
import { checkRetrievals } from "./retrieval-checks.js";

/**
 * A workflow's knowledge bases at assembly, loaded only when it binds one: each declares its scope
 * (`[rag.scope-required]`, `[rag.custom-scope-missing-resolver]`), its index an `isEmpty`
 * (`[rag.empty-check-missing]`), its embedding settings (#1519,
 * `[rag.invalid-dimensions]`), each reranking, then its retrieval against its source's capabilities (#1551,
 * `[rag.invalid-retrieval]`, `[rag.invalid-fusion]`, `[rag.unsupported-capability]`).
 */
export function checkRags(rags: readonly Class[]): void {
  checkScopes(
    rags.map((cls) => {
      const { name, scope } = requireComponent(cls, "rag", "workflowOf").meta;
      return { cls, name, scope };
    }),
  );
  checkEmptyChecks(rags);
  checkEmbeddings(rags);
  if (rags.some((cls) => requireComponent(cls, "rag", "workflowOf").meta.reranker !== undefined))
    checkRerankings(rags);
  checkRetrievals(rags);
}
