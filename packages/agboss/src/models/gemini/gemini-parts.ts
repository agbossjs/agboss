import { ModelProviderInputError } from "../transport/input-error.js";
import { inputKindOfMediaType, type ModelBlobPart } from "../content.js";

/** A file of a message as Gemini takes it: its bytes in base64 and their media type. */
export interface GeminiInlineData {
  readonly inlineData: { readonly mimeType: string; readonly data: string };
}

/** The audio media types Gemini reads. */
const AUDIO_TYPES: ReadonlySet<string> = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/aiff",
  "audio/x-aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
]);

/** The image media types Gemini reads. */
const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
]);

/** Whether Gemini reads a part of this kind and media type; a PDF is the one document, any video type is read. */
function isTaken(part: ModelBlobPart): boolean {
  if (part.kind === "image") return IMAGE_TYPES.has(part.mediaType);
  if (part.kind === "audio") return AUDIO_TYPES.has(part.mediaType);
  if (part.kind === "video") return part.mediaType.startsWith("video/");
  return part.mediaType === "application/pdf";
}

/**
 * A file part as an `inlineData` part. One Gemini does not read is refused as `model.unsupported-input`
 * (never retried, never counted by the breaker) rather than sent to be refused by the API.
 */
export function inlineDataOf(part: ModelBlobPart): GeminiInlineData {
  if (!isTaken(part))
    throw new ModelProviderInputError({
      kind: inputKindOfMediaType(part.mediaType),
      mediaType: part.mediaType,
    });
  return { inlineData: { mimeType: part.mediaType, data: part.data } };
}
