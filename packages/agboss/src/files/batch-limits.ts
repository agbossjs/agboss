import { mediaTypeEssenceOf } from "../a2a/files/a2a-file-options.js";
import { StepError } from "../core/error-families/step-errors.js";
import { hasModelForm } from "./file-needs.js";
import { ModelFileLimit } from "./model-files.js";
import type { FileBatch } from "./visit-files.js";

/** The batch's counts and each file's declared type and size against the agent's limits, before any read. */
export function checkedDeclared(batch: FileBatch): void {
  const { settings, agent } = batch.runtime;
  const count = batch.tally.count + batch.files.length;
  if (count > settings.maxFiles)
    throw new StepError.ModelFileLimit({
      agent,
      limit: ModelFileLimit.MaxFiles,
      actual: count,
      allowed: settings.maxFiles,
    });
  for (const { descriptor } of batch.files) {
    const mediaType = mediaTypeEssenceOf(descriptor.mediaType);
    if (!settings.allowedMediaTypes.includes(mediaType) || !hasModelForm(mediaType))
      throw new StepError.ModelFileLimit({
        agent,
        limit: ModelFileLimit.MediaType,
        actual: mediaType,
        allowed: settings.allowedMediaTypes.join(", "),
      });
    // a size the descriptor declares (none declared: nothing to check before the read)
    const declared = descriptor.sizeBytes ?? 0;
    if (declared > settings.maxFileSize)
      throw new StepError.ModelFileLimit({
        agent,
        limit: ModelFileLimit.MaxFileSize,
        actual: declared,
        allowed: settings.maxFileSize,
      });
  }
}
