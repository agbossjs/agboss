---
section: Changed
issue: 1703
---

**A decision's state takes audio, video and files, and the language limits nothing** (#1703): `Decision.audio`, `Decision.video` and `Decision.file` build the `input_audio`, `video_url` and `file` parts from base64 data URLs (never an address), and a file piece of any media type reaches a decision model as the part of its kind. `MAX_DECISION_QUESTIONS` (200) is gone, and so are the png/jpeg/webp-only refusal and the decision models' input-kind table: no count, size, duration or media type is checked by the framework, and nothing is chunked. A provider refusal (400, 413 or 422) is `DecisionError.InvalidRequest` with the provider's status (`details.status`) and its own message, without the key or bytes it echoes. Under a `@PiiPolicy` an audio, a video, a file or an image of a kind PII has no exemption for cannot be masked and is refused before the call (fail closed), except the pieces of files a file view already let through. Migration: `MAX_DECISION_QUESTIONS` is no longer exported, and `[model.unsupported-input]` is no longer raised at start for a decision model's files: the provider answers a part it cannot take.
