---
section: Fixed
issue: 1626
---

**`agboss holds list | lift | cancel --thread <id>` acts on that thread only** (#1626). The option was accepted and never reached the application, so `agboss holds cancel --thread X` cancelled every held execution of the tenant, and `lift` lifted them all. A second selector next to `--thread` or `--execution` (`--reason`, `--build`, or the two together) was forgotten as well, by the command and by `app.listHeld`, `app.liftHold` and `app.cancelHeld`: all that are given hold now. 0.1.2 and 0.1.3 do both. Until you upgrade, name the execution with `--execution <id>` alone, and look at `--dry-run` first.

**A command no longer accepts an option it ignores** (#1626): `executions stats` took `--since`, `--until`, `--include-running` and `--out` and computed its figures without them (its period is `--window`), `executions export` took `--window`, `--max-samples`, `--build` and `--output`, `executions watch` took `--ephemeral`, `eval status` took `--trigger` and `agboss test` took `--profile`. Each is now an unknown option (exit 2).

**A command line the CLI suggests, and a stored text it prints, are safe to use as they are** (#1626): `nextCommand`, `recommendedCommand` and the commands inside hints wrote a build id, a job id, a thread, a suite or a reason into the line without quoting it, so a value with a space, a quote or `$(…)` did not read back as the same word in a shell; every such line is now built from words by one helper that quotes each. The dry run that `threads cancel | stop` and `pauses reassign | timeout` suggest repeats the options given; it left out `--tenant`, so it looked at the default tenant. The text output of every command shows control and format characters as `\u{1b}` instead of sending them to the terminal, the operators' commands show a line feed inside a stored value too, and `--json` output writes C1 controls, bidi and other format characters as `\uXXXX`, which parses to the same value.

**`agboss chat` and `agboss run` print a model's text without what acts on a terminal** (#1626): control characters, escape sequences (also one split between two pieces of the stream) and bidi overrides are taken out; line breaks, tabs, joiners and variation selectors stay, so emoji are whole. The call you are asked to approve shows every character that shows nothing as `\uXXXX`, also those of an emoji.
