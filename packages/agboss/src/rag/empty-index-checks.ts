import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "../components/injection.js";
import { ragMeta } from "../components/rag.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { canTellEmpty, hasIndex } from "./rag-source.js";

/**
 * `[rag.empty-check-missing]`: a source that builds an index says when a scope of it holds nothing (`isEmpty`), else an
 * index nobody built reads as "no match" and an agent answers without its documents. All of them at once.
 */
export function checkEmptyChecks(rags: readonly Class[]): void {
  const found = rags.flatMap((cls): RuleViolation[] => {
    const prototype = cls.prototype as object;
    if (!hasIndex(prototype) || canTellEmpty(prototype)) return [];
    const { name } = ragMeta(cls);
    const message = `${name}: ${cls.name} has an index and no isEmpty — implement isEmpty(options), so that an index never built is told from a search that matches nothing`;
    return [violation("rag.empty-check-missing", message, [name])];
  });
  if (found.length > 0) throw new ConfigError.GraphRules({ violations: found });
}
