---
section: Added
issue: 1664
---

**`agboss reflect`** (#1664): `summary`, `hotspots`, `anomalies` and `sample` read what the application's runs add up to, with no model call and
nothing written; the owner of a thread is never shown. `agboss generate workflow <name> --template reflection` writes a workflow that reads the
hotspots through the injected `ReflectionService`. The `agboss-evolve` skill has Playbook 7: read the numbers, find the place in the code, discuss
the trade-off with the developer, prove the change.
