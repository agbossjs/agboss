---
section: Fixed
issue: 899
---

**A transcription that is not the whole file fails the step** (#899): the built-in transcriber took a text cut at `transcriptionMaxTokens`, stopped by a content filter or stopped for another reason as the file's whole text, so an agent decided on half a document without a word, and the half was cached for the execution. The step now fails with `StepError.TranscriptionIncomplete` (`step.transcription-incomplete`, `agent`, `reason`), which `.onError` takes; the call is billed and nothing is cached. A project's own `FileTranscriber` says the same with `TranscriptionResult.incomplete`. A file of an earlier turn (`FileSource.History`) is shown as its descriptor instead, `(transcription incomplete)`, and the attempt is remembered in the file store, so a thread is not failed or billed again with every message. A file of a tool's result does not fail the step either, since the tool has run: its answer is withheld and the model reads that. A transcription whose provider gives no reason for its end is still accepted, with a warning in the log. Migration: raise `transcriptionMaxTokens` where long files now fail.
