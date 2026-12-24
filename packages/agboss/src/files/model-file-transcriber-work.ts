import { HumanMessage, SystemMessage } from "../langchain-adapter/messages.js";
import type { ModelBinding } from "../llm/registry.js";
import { contentOf, type ModelBlobPart } from "../models/content.js";
import { FinishReason, unfinishedReasonOf } from "../models/finish-reason.js";
import type { FileContent } from "./file-bytes.js";
import type { TranscribeOptions, TranscriptionResult } from "./file-transcriber.js";
import { answeredUsageOf, reportedCall, reportToFrame } from "../finops/charged-call.js";

/** What the built-in transcriber's model is told (#899 §6). */
export const TRANSCRIBER_SYSTEM = [
  "You transcribe a file for a reader who cannot see it.",
  "Transcribe its text verbatim, in reading order; describe any content that is not text (a photo, a chart, a stamp) in one short line each.",
  "Reply with the transcription only.",
].join(" ");

/** What each reason a transcription stopped early for means to who reads the failure. */
const INCOMPLETE: Readonly<Record<NonNullable<ReturnType<typeof unfinishedReasonOf>>, string>> = {
  [FinishReason.Length]:
    "it was cut at the model's token limit: raise `transcriptionMaxTokens`, or split the file",
  [FinishReason.ContentFilter]: "the provider's content filter stopped it",
  [FinishReason.ToolCalls]: "the model stopped to call a tool",
  [FinishReason.Stop]: "the model stopped",
  unknown: "the model stopped for a reason the framework does not know",
};

/** The file as the one part its model reads: an image, a PDF, an audio or a video. */
function partOf(file: FileContent): ModelBlobPart {
  const data = Buffer.from(file.bytes).toString("base64");
  if (file.mediaType.startsWith("image/"))
    return { kind: "image", mediaType: file.mediaType, data };
  if (file.mediaType.startsWith("audio/"))
    return { kind: "audio", mediaType: file.mediaType, data };
  if (file.mediaType.startsWith("video/"))
    return { kind: "video", mediaType: file.mediaType, data };
  return {
    kind: "file",
    mediaType: file.mediaType,
    ...(file.filename === undefined ? {} : { filename: file.filename }),
    data,
  };
}

/** One call to the transcription model: the text it gave and the call's spend under `files:transcriber`. */
export async function transcribed(
  binding: ModelBinding,
  file: FileContent,
  options: TranscribeOptions,
): Promise<TranscriptionResult> {
  const messages = [
    new SystemMessage(TRANSCRIBER_SYSTEM),
    new HumanMessage({ content: contentOf("Transcribe this file.", [partOf(file)]) }),
  ];
  const caller = "files:transcriber";
  const { settings } = binding;
  const response = await reportedCall(caller, settings, messages, (callbacks) =>
    binding.model.invoke(messages, { signal: options.signal, callbacks }),
  );
  const unfinished = unfinishedReasonOf(response);
  return {
    text: response.text,
    ...(unfinished === undefined ? {} : { incomplete: INCOMPLETE[unfinished] }),
    usage: answeredUsageOf({ caller, settings, sink: reportToFrame }, response),
  };
}
