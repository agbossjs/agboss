---
section: Added
issue: 1683
---

**`agboss eval shadow-replay` replays multimodal executions and finds the calls of masked fields** (#1683, the follow-up of #1586):
a kept file (a `RedactedFile`, no bytes) is given to the candidate as a stub of its media type — the bytes its media check
accepts, a 1x1 picture for png, jpeg, webp and gif, a one-page PDF, the signature of an audio or a video type — made from the
file's digest, one stub per kept file, as an inline `FileDto` (an earlier turn's file: a stored file of that turn's execution),
so a trace with files no longer ends `new-error`. The kept `fileTranscripts` move from the original's digest to the stub's and
a frozen transcriber answers from them, so a transcription production made is not paid for again (a candidate that
transcribes with another model transcribes itself). The cassette compares a call's input in the masked domain: the kept and
the live input both go through the boundary DTO's `sensitive` fields under one key of the replay and the observability
masks' text, so a hashless `PiiAction.mask()` field no longer diverges, `mask({ keepLast })` matches on its visible part and a
wrong `tokenize()` entity still diverges; the answer returned stays as kept.
