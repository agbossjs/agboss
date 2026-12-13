import type { AssembledWorkflow } from "../workflow.js";
import { directoryOf } from "../models/workflow-models.js";
import { ModelKind } from "../models/model-kind.js";
import type { Slot } from "./manifest-profile.js";

/**
 * The embedding models of its knowledge bases (#1519): `<workflow>/embeddings:<rag>`, the provider that serves
 * each (the one named, else the one of its kind that serves the model) and its `dimensions` as a parameter —
 * vectors of another model or length would not match the index the lock was taken with.
 */
export function embeddingSlotsOf(workflow: AssembledWorkflow): Slot[] {
  const embeddings = workflow.embeddings ?? [];
  if (embeddings.length === 0) return [];
  const name = workflow.config.name;
  const directory = directoryOf(workflow.modelProviders);
  return embeddings.map((one): Slot => {
    const resolution = directory.resolve({
      // Stryker disable next-line StringLiteral: equivalent: the key names only a problem, and a problem keeps the name it gave
      key: `ragEmbeddings.${one.name}`,
      model: one.model,
      purpose: ModelKind.Embeddings,
      modelProvider: one.modelProvider,
    });
    const provider =
      resolution.kind === "resolved" ? resolution.provider.options.name : one.modelProvider;
    return [
      `${name}/embeddings:${one.name}`,
      {
        model: one.model,
        modelProvider: provider,
        parameters: one.dimensions === undefined ? {} : { dimensions: one.dimensions },
      },
    ];
  });
}
