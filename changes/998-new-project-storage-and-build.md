---
section: Changed
issue: 998
---

**A new project keeps its spend and its pauses over a restart, and passes its own pull request gate as written** (#998). `agboss create`
writes a SQLite `@DatabaseStorage` (`src/storages/`, the file `AGBOSS_SQLITE_PATH` names, `:memory:` in the tests), so a daily budget
no longer starts at zero with every process, and the application checks with no warning. It writes the git-ignored `.env`,
readable by its owner alone, with a random `AGBOSS_PII_SECRET` of the project's own. `npm run build` compiles `src/` into `dist/` with its prompt files, and
`gates.yaml` names the build, the skills, the signing and `language: { warnings: error }`. `agboss generate judge` writes starter
drafts of the judge's fixtures to `src/eval-suites/judges/<judge>.fixture-drafts.jsonl`. An existing project is not changed.
What is left to the project: `protected` and `release` refuse the model aliases the template names until they are pinned or allowed
in `gates.yaml` (`[model.unpinned-alias]`, #1461).
