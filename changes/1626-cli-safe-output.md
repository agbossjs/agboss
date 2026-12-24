---
section: Fixed
issue: 1626
---

**A command line the CLI suggests, and a stored text it prints, are safe to use as they are** (#1626): `nextCommand`, `recommendedCommand` and the commands inside hints wrote a build id, a job id, a thread, a suite or a reason into the line without quoting it, so a value with a space, a quote or `$(…)` did not read back as the same word in a shell; every such line is now built from words by one helper that quotes each. The text output of every command except `chat` and `run` shows control and format characters as `\u{1b}` instead of sending them to the terminal, the operators' commands show a line feed inside a stored value too, and `--json` output writes C1 controls, bidi and other format characters as `\uXXXX`, which parses to the same value. `executions watch` keeps its own styling.
