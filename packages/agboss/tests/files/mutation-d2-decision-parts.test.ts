/** #1269, #1703 AC3/AC5: files in a decision model's state follow it as parts of their own wire shape; no media type is refused. */
import { describe, expect, it } from "vitest";
import { decisionStateWith, mediaPayloadsOf } from "../../src/files/decision-parts.js";
import { markRedacted, type FilePiece } from "../../src/files/file-pieces.js";

const image = (mediaType: string): FilePiece => ({ kind: "image", mediaType, data: "QUJD" });

describe("#1269: decisionStateWith", () => {
  it("no pieces: the state itself, whatever it is", () => {
    const object = { a: 1 };
    const parts = ["x"];

    expect(decisionStateWith("t", [])).toBe("t");
    expect(decisionStateWith(object, [])).toBe(object);
    expect(decisionStateWith(parts, [])).toBe(parts);
  });

  it("a text state is the first part, a text piece follows as its text", () => {
    expect(decisionStateWith("state", [{ kind: "text", text: "heading" }])).toEqual([
      "state",
      "heading",
    ]);
  });

  it("a JSON object state is its JSON text", () => {
    expect(decisionStateWith({ a: 1 }, [{ kind: "text", text: "t" }])).toEqual(['{"a":1}', "t"]);
  });

  it("a list state keeps its parts", () => {
    expect(decisionStateWith(["one", "two"], [{ kind: "text", text: "t" }])).toEqual([
      "one",
      "two",
      "t",
    ]);
  });

  it.each(["image/png", "image/jpeg", "image/webp"])(
    "%s is an image part as a data URL",
    (type) => {
      expect(decisionStateWith("s", [image(type)])).toEqual([
        "s",
        { type: "image_url", image_url: { url: `data:${type};base64,QUJD` } },
      ]);
    },
  );

  it("AC3: an image of any type is a part, the provider decides on a gif", () => {
    expect(decisionStateWith("s", [image("image/gif")])).toEqual([
      "s",
      { type: "image_url", image_url: { url: "data:image/gif;base64,QUJD" } },
    ]);
  });

  it("AC5: a PDF is a file part with its data URL and its filename", () => {
    const pdf: FilePiece = {
      kind: "file",
      mediaType: "application/pdf",
      data: "QUJD",
      filename: "a.pdf",
    };

    expect(decisionStateWith("s", [pdf])).toEqual([
      "s",
      { type: "file", file: { file_data: "data:application/pdf;base64,QUJD", filename: "a.pdf" } },
    ]);
  });

  it("AC5: a file without a name is named file", () => {
    expect(
      decisionStateWith("s", [{ kind: "file", mediaType: "application/pdf", data: "QUJD" }]),
    ).toEqual([
      "s",
      { type: "file", file: { file_data: "data:application/pdf;base64,QUJD", filename: "file" } },
    ]);
  });

  it("AC5: an audio is input_audio with raw base64 and its format; a video is video_url", () => {
    expect(
      decisionStateWith("s", [
        { kind: "audio", mediaType: "audio/mpeg", data: "QUJD" },
        { kind: "video", mediaType: "video/mp4", data: "QUJD" },
      ]),
    ).toEqual([
      "s",
      { type: "input_audio", input_audio: { data: "QUJD", format: "mp3" } },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,QUJD" } },
    ]);
  });

  it("the payloads of media pieces are what the parts carry: raw base64 of an audio, the data URL of the rest", () => {
    const payloads = mediaPayloadsOf([
      { kind: "text", text: "heading" },
      { kind: "audio", mediaType: "audio/wav", data: "AAAA" },
      { kind: "video", mediaType: "video/mp4", data: "BBBB" },
      image("image/png"),
    ]);

    expect([...payloads].sort()).toEqual(
      ["AAAA", "data:image/png;base64,QUJD", "data:video/mp4;base64,BBBB"].sort(),
    );
  });

  it("unmaskedOnly leaves out redacted media pieces while keeping unmasked ones", () => {
    const plain = image("image/png");
    const [redacted] = markRedacted([image("image/jpeg")]);
    if (redacted === undefined) throw new Error("expected redacted piece");
    const pieces: readonly FilePiece[] = [{ kind: "text", text: "heading" }, plain, redacted];

    expect([...mediaPayloadsOf(pieces)].sort()).toEqual([
      "data:image/jpeg;base64,QUJD",
      "data:image/png;base64,QUJD",
    ]);
    expect([...mediaPayloadsOf(pieces, true)]).toEqual(["data:image/png;base64,QUJD"]);
  });
});
