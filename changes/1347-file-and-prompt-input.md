---
section: Breaking
issue: 1347
---

**`file()` and `PromptInput` are no longer exported** (#1347): a prompt is a path or `inline(…)`, and the
framework reads the file itself. Migration: write `prompt: "./agent.prompt.md"` in place of `prompt: file("./agent.prompt.md")`,
`string` in place of `PromptInput`, and `readFileSync(new URL("./fixture.md", import.meta.url), "utf-8")` for any
other text file.
