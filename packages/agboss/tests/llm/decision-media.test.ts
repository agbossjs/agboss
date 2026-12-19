/** #1703 AC5: audio, video and file parts of a decision's state, in the Decisions API's wire shapes. */
import { describe, expect, it } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { Decision } from "../../src/index.js";

const B64 = "UklGRgA=";

describe("AC5: Decision.audio", () => {
  it("is input_audio: raw base64 without the data: prefix, and the format of the media type", () => {
    expect(Decision.audio(`data:audio/wav;base64,${B64}`)).toEqual({
      type: "input_audio",
      input_audio: { data: B64, format: "wav" },
    });
  });

  it.each([
    ["audio/x-wav", "wav"],
    ["audio/wave", "wav"],
    ["audio/vnd.wave", "wav"],
    ["audio/x-wave", "wav"],
    ["audio/x-m4a", "m4a"],
    ["audio/aiff", "aiff"],
    ["audio/x-aiff", "aiff"],
    ["audio/aac", "aac"],
    ["audio/flac", "flac"],
    ["audio/mpeg", "mp3"],
    ["audio/mp4", "m4a"],
    ["audio/ogg", "ogg"],
    ["audio/opus", "opus"],
    ["audio/webm", "webm"],
    ["audio/anything-new", "anything-new"],
    ["audio/constructor", "constructor"],
  ])("%s has the format %s: no list of formats refuses a new one", (mediaType, format) => {
    expect(Decision.audio(`data:${mediaType};base64,${B64}`)).toMatchObject({
      input_audio: { format },
    });
  });
});

describe("AC5: Decision.video", () => {
  it("is video_url holding the data URL itself", () => {
    const url = `data:video/mp4;base64,${B64}`;

    expect(Decision.video(url)).toEqual({ type: "video_url", video_url: { url } });
  });
});

describe("AC5: Decision.file", () => {
  it("is file with its data URL as file_data and its filename", () => {
    const url = `data:application/pdf;base64,${B64}`;

    expect(Decision.file(url, "report.pdf")).toEqual({
      type: "file",
      file: { file_data: url, filename: "report.pdf" },
    });
  });
});

describe("AC5: data or base64 only, never an address", () => {
  it.each([
    ["audio from https", () => Decision.audio("https://x.test/a.wav")],
    ["audio of another kind", () => Decision.audio(`data:video/mp4;base64,${B64}`)],
    ["audio that is not base64", () => Decision.audio("data:audio/wav,abc")],
    ["audio with no data", () => Decision.audio("data:audio/wav;base64,")],
    ["video from https", () => Decision.video("https://x.test/a.mp4")],
    ["video of another kind", () => Decision.video(`data:audio/wav;base64,${B64}`)],
    ["file from https", () => Decision.file("https://x.test/a.pdf", "a.pdf")],
    ["file from a path", () => Decision.file("/tmp/a.pdf", "a.pdf")],
    ["image from https", () => Decision.image("https://x.test/a.png")],
    ["image of another kind", () => Decision.image(`data:audio/wav;base64,${B64}`)],
  ])("%s is refused", (_, build) => {
    expect(build).toThrow(DecisionError.InvalidRequest);
  });

  it("an image of any kind is a data URL the builder takes: the provider decides on a gif", () => {
    expect(Decision.image(`data:image/gif;base64,${B64}`)).toEqual({
      type: "image_url",
      image_url: { url: `data:image/gif;base64,${B64}` },
    });
  });
});
