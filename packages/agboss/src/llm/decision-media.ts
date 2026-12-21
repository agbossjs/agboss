import { DecisionError } from "../core/error-families/decision-errors.js";

/**
 * Audio, video and file parts of a decision's state, in the Decisions API's wire shapes. Each takes
 * a base64 data URL and nothing else, never an address: no format, size, count or duration is
 * checked here, the provider decides what it takes and says so as a `DecisionError`.
 */

/** An audio clip: `input_audio`, raw base64 with no `data:` prefix, and its format. */
export interface DecisionAudio {
  readonly type: "input_audio";
  readonly input_audio: { readonly data: string; readonly format: string };
}

/** A video: `video_url` with the data URL itself. */
export interface DecisionVideo {
  readonly type: "video_url";
  readonly video_url: { readonly url: string };
}

/** A file (a PDF, …): `file` with its data URL and name. */
export interface DecisionFile {
  readonly type: "file";
  readonly file: { readonly file_data: string; readonly filename: string };
}

const DATA_URL =
  /^data:(?<kind>[a-z]+)\/(?<subtype>[^;,\s]+);base64,(?<data>[A-Za-z0-9+/]+={0,2})$/u;

/** The wire's name of a format a media type's subtype names differently. */
const FORMAT_ALIASES: Readonly<Record<string, string>> = {
  mpeg: "mp3",
  mpeg3: "mp3",
  "mpeg-3": "mp3",
  mp4: "m4a",
  wave: "wav",
  "vnd.wave": "wav",
};

const refuse = (builder: string, expected: string): never => {
  throw new DecisionError.InvalidRequest({
    message: `${builder}: only a base64 data URL (${expected}), never an address`,
  });
};

/** The data URL's parts when it is a base64 data URL of `kind` (`audio`, `video`), else a refusal. */
function dataUrlOf(
  builder: string,
  kind: string | undefined,
  dataUrl: string,
): { readonly subtype: string; readonly data: string } {
  const groups = DATA_URL.exec(dataUrl)?.groups;
  if (groups === undefined || (kind !== undefined && groups.kind !== kind))
    return refuse(builder, `data:${kind ?? "…"}/…;base64,…`);
  return { subtype: String(groups.subtype), data: String(groups.data) };
}

/** An audio clip of a data URL (`data:audio/wav;base64,…`); its format is the media type's. */
export function decisionAudio(dataUrl: string): DecisionAudio {
  const { subtype, data } = dataUrlOf("Decision.audio", "audio", dataUrl);
  const name = subtype.replace(/^x-/u, "");
  return {
    type: "input_audio",
    input_audio: {
      data,
      format: Object.hasOwn(FORMAT_ALIASES, name) ? (FORMAT_ALIASES[name] ?? name) : name,
    },
  };
}

/** A video of a data URL (`data:video/mp4;base64,…`). */
export function decisionVideo(dataUrl: string): DecisionVideo {
  dataUrlOf("Decision.video", "video", dataUrl);
  return { type: "video_url", video_url: { url: dataUrl } };
}

/** A file of a data URL of any media type (`data:application/pdf;base64,…`) and its name. */
export function decisionFile(dataUrl: string, filename: string): DecisionFile {
  dataUrlOf("Decision.file", undefined, dataUrl);
  return { type: "file", file: { file_data: dataUrl, filename } };
}
