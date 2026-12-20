import { inputKindOfMediaType, partOfBlock, type ModelBlobPart } from "../content.js";
import { ModelProviderInputError } from "../transport/input-error.js";
import type { WireBlock } from "./bedrock-types.js";

/** The formats Converse reads, by media type. */
const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};
const DOCUMENT_FORMATS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
};
const VIDEO_FORMATS: Readonly<Record<string, string>> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "video/webm": "webm",
  "video/x-flv": "flv",
  "video/mpeg": "mpeg",
  "video/x-ms-wmv": "wmv",
  "video/3gpp": "three_gp",
};

const bytesOf = (part: ModelBlobPart) => ({ source: { bytes: part.data } });

// Stryker disable next-line Regex: equivalent: a run of characters or each one of them becomes spaces, and the next step joins them
const UNSAFE_NAME_CHARACTERS = /[^A-Za-z0-9\-()[\] ]+/g;

/** A document's name: Converse takes letters, digits, single spaces, hyphens and brackets only. */
const documentName = (filename: string | undefined): string =>
  // Stryker disable next-line StringLiteral: equivalent: an empty name falls back to "document" at the end
  (filename ?? "document")
    .replace(/\.[A-Za-z0-9]+$/, "")
    .replace(UNSAFE_NAME_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim() || "document";

/**
 * A file part as Converse's block: an `image`, a `document` or a `video`, its bytes base64. Any other type —
 * audio, an unknown file type — is an input the model cannot take (`ModelProviderInputError`).
 */
export function wireBlockOfPart(part: ModelBlobPart): WireBlock {
  const image = part.kind === "image" ? IMAGE_FORMATS[part.mediaType] : undefined;
  if (image !== undefined) return { image: { format: image, ...bytesOf(part) } };
  const document = part.kind === "file" ? DOCUMENT_FORMATS[part.mediaType] : undefined;
  if (document !== undefined)
    return {
      document: {
        format: document,
        name: documentName("filename" in part ? part.filename : undefined),
        ...bytesOf(part),
      },
    };
  const video = part.kind === "video" ? VIDEO_FORMATS[part.mediaType] : undefined;
  if (video !== undefined) return { video: { format: video, ...bytesOf(part) } };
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
