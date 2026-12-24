---
section: Added
issue: 1629
---

**`agboss gate run` keeps why a gate failed, by name and code** (#1629, part 1 of the verdict summary): the `--json` result of a failed language, compatibility or gate stage now carries `problems` (the file, the rule's code and, for an approval or intent rule, the item), the eval stage carries `evalVerdicts` (each suite's cases passed and failed, each failed case by its name, cohorts, failed check names, `FailureAttribution`, draft intent ids and the command that settles it) on a pass and on a failure alike, and a hidden set's refusal carries `holdout` (the code, the suite and the gap). Nothing a case said or was asked, a judge's reason, an error's message, an evidence summary or a hidden case's id is kept.
