/** #1518: the files Gemini reads, by kind and media type; any other is the call's own refusal. */
import { describe, expect, it } from "vitest";
import type { ModelBlobPart } from "../../../src/models/content.js";
import { inlineDataOf } from "../../../src/models/gemini/gemini-parts.js";
import { ModelProviderInputError } from "../../../src/models/transport/input-error.js";

const part = (kind: ModelBlobPart["kind"], mediaType: string): ModelBlobPart => ({
  kind,
  mediaType,
  data: "QUJD",
});

describe("#1518: a file as inlineData", () => {
  it.each([
    ["image", "image/png"],
    ["image", "image/jpeg"],
    ["image", "image/webp"],
    ["image", "image/heic"],
    ["image", "image/heif"],
    ["audio", "audio/wav"],
    ["audio", "audio/x-wav"],
    ["audio", "audio/mpeg"],
    ["audio", "audio/mp3"],
    ["audio", "audio/aiff"],
    ["audio", "audio/x-aiff"],
    ["audio", "audio/aac"],
    ["audio", "audio/ogg"],
    ["audio", "audio/flac"],
    ["video", "video/mp4"],
    ["video", "video/quicktime"],
    ["file", "application/pdf"],
  ] as const)("a %s of %s is read", (kind, mediaType) => {
    expect(inlineDataOf(part(kind, mediaType))).toStrictEqual({
      inlineData: { mimeType: mediaType, data: "QUJD" },
    });
  });

  it.each([
    ["image", "image/gif"],
    ["image", "image/bmp"],
    ["image", "audio/wav"],
    ["audio", "audio/amr"],
    ["audio", "image/png"],
    ["video", "audio/mpeg"],
    ["video", "application/pdf"],
    ["file", "application/zip"],
    ["file", "text/plain"],
    ["file", "image/png"],
  ] as const)(
    "a %s of %s is refused as the call's own input, naming its type",
    (kind, mediaType) => {
      const refusal = (() => {
        try {
          inlineDataOf(part(kind, mediaType));
        } catch (error) {
          return error;
        }
        return undefined;
      })();

      expect(refusal).toBeInstanceOf(ModelProviderInputError);
      expect(refusal).toMatchObject({ mediaType });
    },
  );
});
