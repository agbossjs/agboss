---
section: Fixed
issue: 1450
---

**The flow-patterns example names a model the OpenRouter catalog lists** (#1450): the audio-note agent used
`google/gemini-2.5-flash`, which OpenRouter no longer lists, so `agboss check --models` failed. It now uses
`google/gemini-3.6-flash` (audio, image, file and video input). No migration.
