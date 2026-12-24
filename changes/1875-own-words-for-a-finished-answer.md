---
section: Fixed
issue: 1875
---

**A transcription of a server with its own word for a finished answer is accepted** (#1875): Together AI may end an answer with `eos`, Hugging Face Text Generation Inference with `eos_token` or `stop_sequence`. They mean `FinishReason.Stop` now, so a finished transcription or redaction from such a server no longer fails its step. No migration.
