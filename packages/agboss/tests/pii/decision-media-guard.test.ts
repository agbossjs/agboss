/**
 * #1703 (files-pii mutation shard): the guard's rules one at a time. A part is a media part only in the
 * exact wire shape; any other media-typed part is refused whatever is allowed; only what is allowed goes.
 */
import { describe, expect, it } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import {
  assertMaskable,
  isExemptImageType,
  isImagePart,
  isMediaPart,
  sentMediaTypesIn,
} from "../../src/pii/decision-media-guard.js";

const B64 = "QUJD";
const PNG = `data:image/png;base64,${B64}`;
const GIF = `data:image/gif;base64,${B64}`;
const PDF = `data:application/pdf;base64,${B64}`;
const image = (url: unknown, extra: object = {}) => ({
  type: "image_url",
  image_url: { url, ...extra },
});
const file = (data: unknown, filename: unknown = "a.pdf") => ({
  type: "file",
  file: { file_data: data, filename },
});
const audio = (data: unknown, format: unknown = "wav") => ({
  type: "input_audio",
  input_audio: { data, format },
});
const video = (url: unknown) => ({ type: "video_url", video_url: { url } });

const refusedWith = (state: unknown, allowed: ReadonlySet<string> = new Set()): string => {
  try {
    assertMaskable({ state }, allowed);
  } catch (error) {
    expect(error).toBeInstanceOf(DecisionError.InvalidRequest);
    return (error as DecisionError.InvalidRequest).message;
  }
  return "";
};

describe("which images PII exempts", () => {
  it.each(["image/png", "image/jpeg", "image/webp"])("%s is exempt", (type) => {
    expect(isExemptImageType(type)).toBe(true);
  });

  it.each(["image/gif", "image/svg+xml", "audio/wav", "", "png", "image/png2"])(
    "%s is not",
    (type) => {
      expect(isExemptImageType(type)).toBe(false);
    },
  );
});

describe("an exempt image part", () => {
  it("is a whole png, jpeg or webp data URL, alone or with a detail", () => {
    expect(isImagePart(image(PNG))).toBe(true);
    expect(isImagePart(image(`data:image/jpeg;base64,${B64}==`))).toBe(true);
    expect(isImagePart(image(`data:image/webp;base64,${B64}=`))).toBe(true);
    expect(isImagePart(image(PNG, { detail: "low" }))).toBe(true);
  });

  it.each([
    ["an image of another kind", image(GIF)],
    ["a url that does not start as a data URL", image(`x${PNG}`)],
    ["a url with something after the data", image(`${PNG}!`)],
    ["a url that is not a string", image(5)],
    ["a url that is an object printing as one", image({ toString: () => PNG })],
    ["another key in the body", image(PNG, { other: 1 })],
    ["another key beside the body", { ...image(PNG), note: "x" }],
    ["a body that is a string", { type: "image_url", image_url: PNG }],
    ["another type", { type: "file", image_url: { url: PNG } }],
    ["a list", [image(PNG)]],
    ["null", null],
    ["undefined", undefined],
    ["a string", PNG],
    ["a number", 5],
  ])("is not %s", (_, value) => {
    expect(isImagePart(value)).toBe(false);
  });
});

describe("a media part is one of the exact wire shapes", () => {
  it.each([
    ["an audio", audio(B64)],
    ["a video", video(`data:video/mp4;base64,${B64}`)],
    ["a file", file(PDF)],
    ["an image of another kind", image(GIF)],
    ["an image with a detail", image(GIF, { detail: "high" })],
  ])("%s is", (_, part) => {
    expect(isMediaPart(part)).toBe(true);
  });

  it.each([
    ["an image by an address", image("https://x.test/a.png")],
    ["a data URL that is not base64", image("data:image/gif,abc")],
    ["an image with a detail that is no text", image(GIF, { detail: 5 })],
    ["an image with another key", image(GIF, { file_id: "f" })],
    ["a file by file_id", { type: "file", file: { file_id: "f" } }],
    ["a file whose name is no text", file(PDF, 7)],
    ["a file with no name", { type: "file", file: { file_data: PDF } }],
    ["a file of an address", file("https://x.test/a.pdf")],
    ["an audio whose data is no text", audio(5)],
    ["an audio whose format is no text", audio(B64, 5)],
    [
      "an audio with a key more",
      { type: "input_audio", input_audio: { data: B64, format: "wav", x: 1 } },
    ],
    ["a video of an address", video("https://x.test/a.mp4")],
    [
      "a video whose url is an object printing as a data URL",
      video({ toString: () => `data:video/mp4;base64,${B64}` }),
    ],
    ["a data URL that only ends one: an address with it inside", image(`https://x.test/?${GIF}`)],
    ["a data URL with something before it", image(`x${GIF}`)],
    ["a video with its body null", { type: "video_url", video_url: null }],
    ["a video with its body undefined", { type: "video_url", video_url: undefined }],
    ["a video with its body a number", { type: "video_url", video_url: 5 }],
    ["a part with a key more", { ...video(`data:video/mp4;base64,${B64}`), note: 1 }],
    ["a part with its body missing", { type: "video_url" }],
    ["a body that is a list", { type: "video_url", video_url: [] }],
    ["not typed as media", { type: "note", note: { url: PNG } }],
    ["a list", Object.assign([], file(PDF))],
    ["null", null],
    ["undefined", undefined],
    ["a string", "file"],
    ["a number", 3],
  ])("%s is not", (_, part) => {
    expect(isMediaPart(part)).toBe(false);
  });
});

describe("refusing before the call", () => {
  it("names the media type of what it refuses, and keeps it in the details", () => {
    const error = (() => {
      try {
        assertMaskable({ state: [audio(B64)] });
      } catch (caught) {
        return caught as DecisionError.InvalidRequest;
      }
      throw new Error("not refused");
    })();

    expect(error.message).toBe(
      "a audio/wav part in a decision's state under a PII policy: its bytes cannot be masked, so it goes to a model only where the file policy allows it; refused before the call",
    );
    expect(error.details).toEqual({ mediaType: "audio/wav" });
  });

  it("says what a part of another shape is", () => {
    expect(refusedWith([image("https://x.test/a.png")])).toContain(
      "a image_url (unrecognised shape) part",
    );
    expect(refusedWith([{ type: "file", file: {} }])).toContain("a file (unrecognised shape) part");
  });

  it("a media type is read from the data URL, and 'unknown' when it names none", () => {
    expect(refusedWith([file(PDF)])).toContain("a application/pdf part");
    expect(refusedWith([file(`data:;base64,${B64}`)])).toContain("a unknown part");
    expect(refusedWith([video(`data:video/mp4;base64,${B64}`)])).toContain("a video/mp4 part");
  });

  it("an unrecognised part is refused even when its bytes are allowed", () => {
    const allowed = new Set(["https://x.test/a.png", "f", GIF]);

    expect(refusedWith([image("https://x.test/a.png")], allowed)).not.toBe("");
    expect(refusedWith([{ type: "file", file: { file_id: "f" } }], allowed)).not.toBe("");
  });

  it("a part of an unknown shape is refused even where everything is allowed", () => {
    class Everything extends Set<string> {
      override has(): boolean {
        return true;
      }
    }
    const everything = new Everything();

    expect(refusedWith([image("https://x.test/a.png")], everything)).toContain(
      "image_url (unrecognised shape)",
    );
    expect(sentMediaTypesIn([image("https://x.test/a.png")], everything)).toEqual([]);
  });

  it("passes the exempt images, the allowed parts and what is no media; refuses the rest", () => {
    const allowed = new Set([B64, PDF]);

    expect(refusedWith(["t", 5, null, undefined, [], { a: ["x", { b: null }] }])).toBe("");
    expect(refusedWith([image(PNG)])).toBe("");
    expect(refusedWith([audio(B64), file(PDF)], allowed)).toBe("");
    expect(refusedWith([audio("OTHER")], allowed)).toContain("audio/wav");
    expect(refusedWith([file(`data:application/zip;base64,${B64}`)], allowed)).toContain(
      "application/zip",
    );
  });

  it("looks inside lists and objects at any depth, and the first refusal is the one named", () => {
    expect(refusedWith({ a: [{ b: file(PDF) }] })).toContain("application/pdf");
    expect(refusedWith([[video(`data:video/mp4;base64,${B64}`)], file(PDF)])).toContain(
      "video/mp4",
    );
  });

  it("allows nothing by default", () => {
    expect(() => {
      assertMaskable({ state: [audio(B64)] });
    }).toThrow(DecisionError.InvalidRequest);
  });
});

describe("the media types sent unmasked", () => {
  const allowed = new Set([B64, PDF, GIF]);

  it("one per allowed part, in order, at any depth; exempt images and unallowed parts are none", () => {
    const state = [
      "text",
      audio(B64),
      image(PNG),
      { nested: [file(PDF), video(`data:video/mp4;base64,${B64}`)] },
      image(GIF),
    ];

    expect(sentMediaTypesIn(state, allowed)).toEqual(["audio/wav", "application/pdf", "image/gif"]);
  });

  it("is none for what is no media: texts, numbers, null, undefined, empty lists", () => {
    expect(sentMediaTypesIn(["a", 5, null, undefined, [], {}, true], allowed)).toEqual([]);
    expect(sentMediaTypesIn("abc", allowed)).toEqual([]);
    expect(sentMediaTypesIn(null, allowed)).toEqual([]);
  });

  it("an unrecognised part is none: it is never sent", () => {
    expect(
      sentMediaTypesIn([image("https://x.test/a.png")], new Set(["https://x.test/a.png"])),
    ).toEqual([]);
  });
});
