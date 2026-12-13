import { inputKindOfMediaType, partOfBlock, type ModelBlobPart } from "../content.js";
import { ModelProviderInputError } from "../transport/input-error.js";
import type { WireBlock } from "./anthropic-types.js";

/** The image types the API reads. */
const IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const sourceOf = (part: ModelBlobPart) => ({
  type: "base64",
  media_type: part.mediaType,
  data: part.data,
});

/**
 * A file part as the API's block: an image (JPEG, PNG, GIF, WebP) or a PDF `document`. Anything else —
 * audio, video, another file type — is an input the model cannot take (`ModelProviderInputError`).
 */
export function wireBlockOfPart(part: ModelBlobPart): WireBlock {
  if (part.kind === "image" && IMAGE_TYPES.includes(part.mediaType))
    return { type: "image", source: sourceOf(part) };
  if (part.kind === "file" && part.mediaType === "application/pdf")
    return {
      type: "document",
      source: sourceOf(part),
      ...(part.filename === undefined ? {} : { title: part.filename }),
    };
  throw new ModelProviderInputError({
    kind: inputKindOfMediaType(part.mediaType),
    mediaType: part.mediaType,
  });
}

/** The block an `agboss_part` content block is, or `undefined` for any other block. */
export function partBlockOf(block: unknown): WireBlock | undefined {
  const part = partOfBlock(block);
  return part === undefined ? undefined : wireBlockOfPart(part);
}
