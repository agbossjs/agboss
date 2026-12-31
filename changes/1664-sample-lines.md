---
section: Fixed
issue: 1664
---

**`agboss reflect sample` and `agboss executions fork` print their JSON on lines of its own** (#1664): each line feed was shown as `\u{a}`, so the text
was one long line that no JSON parser read. `--json` on stdout was right before.
