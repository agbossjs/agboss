import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "../components/injection.js";
import { requireComponent } from "../components/metadata.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { shownLimit } from "../graph/count-limit.js";
import { isModelProviderClass } from "../models/model-provider.decorator.js";

/**
 * The embedding settings of knowledge bases at assembly (#1519), all at once: `[rag.invalid-dimensions]` for a
 * `dimensions` that is no whole number from 1, or one with no `embeddingModel` to ask it of; an
 * `embeddingModel` that is no name; an `embeddingProvider` that is no `@ModelProvider` class
 * (`[model.missing-provider]`). Whether a provider serves the model is the model rules' (`[model.unserved-embedding-model]`).
 */
export function checkEmbeddings(rags: readonly Class[]): void {
  const found = rags.flatMap((cls): RuleViolation[] => {
    const { name, embeddingModel, dimensions, embeddingProvider } = requireComponent(
      cls,
      "rag",
      "workflowOf",
    ).meta;
    return [
      ...dimensionViolations(name, embeddingModel, dimensions),
      ...(embeddingModel !== undefined &&
      (typeof embeddingModel !== "string" || embeddingModel.trim() === "")
        ? [
            violation(
              "rag.invalid-dimensions",
              `${name}: embeddingModel is ${shownLimit(embeddingModel)}, not a model name`,
              [name],
            ),
          ]
        : []),
      ...(embeddingProvider !== undefined && !isModelProviderClass(embeddingProvider)
        ? [
            violation(
              "model.missing-provider",
              `${name}: embeddingProvider is no @ModelProvider class`,
              [name],
            ),
          ]
        : []),
    ];
  });
  if (found.length > 0) throw new ConfigError.GraphRules({ violations: found });
}

function dimensionViolations(name: string, model: unknown, dimensions: unknown): RuleViolation[] {
  if (dimensions === undefined) return [];
  // `Number.isInteger` is false for what is no number
  if (!Number.isInteger(dimensions) || (dimensions as number) <= 0)
    return [
      violation(
        "rag.invalid-dimensions",
        `${name}: dimensions is ${shownLimit(dimensions)}, not a whole number from 1`,
        [name],
      ),
    ];
  if (model === undefined)
    return [
      violation(
        "rag.invalid-dimensions",
        `${name}: dimensions ${shownLimit(dimensions)} without an embeddingModel to ask them of — name the embeddingModel`,
        [name],
      ),
    ];
  return [];
}
