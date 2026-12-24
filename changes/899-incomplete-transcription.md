---
section: Fixed
issue: 899
---

**A transcription that is not the whole file fails the step** (#899): the built-in transcriber took a text cut at `transcriptionMaxTokens`, stopped by a content filter or stopped for another reason as the file's whole text, so an agent decided on half a document without a word, and the half was cached for the execution. The step now fails with `StepError.TranscriptionIncomplete` (`step.transcription-incomplete`, `agent`, `reason`), which `.onError` takes; the call is billed and nothing is cached. A project's own `FileTranscriber` says the same with `TranscriptionResult.incomplete`. Migration: raise `transcriptionMaxTokens` where long files now fail.
