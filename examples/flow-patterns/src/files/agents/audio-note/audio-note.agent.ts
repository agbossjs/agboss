import { Agent, FileView, ModelFiles, inline } from "@agboss/core";
import { Reasoning, ReasoningEffort } from "@agboss/core/models";
import { megabytes } from "@agboss/core/units";
import { AudioNoteRequestDto } from "../../dto/audio-note-request.dto.js";

/** Listens to a voice note: an audio part, to a model that takes audio. */
@Agent({
  name: "audio-note-agent",
  description: "Summarises a voice note",
  prompt: inline("Summarise the voice note in one sentence."),
  model: "google/gemini-3.6-flash",
  // the model cannot turn thinking off; an effort alone is bounded by maxTokens (#1462)
  reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
  input: { request: AudioNoteRequestDto },
  files: ModelFiles.of({
    views: [FileView.Original],
    allowedMediaTypes: ["audio/mpeg", "audio/mp4"],
    maxFileSize: megabytes(5),
    maxTotalFileSize: megabytes(5),
  }),
})
export class AudioNoteAgent {}
