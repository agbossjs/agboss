---
section: Fixed
issue: 1662
---

**A coding agent asks before `agboss create`** (#1662): the `agboss` skill now loads for a bare
`npx agboss create <name>`, asks the language first and then every open policy (retention, budgets,
personal data, where it runs, what traces show), and only then runs `--yes`. Without a terminal
`agboss create` no longer answers "pass --yes" alone: it tells a coding agent to ask the person first.
