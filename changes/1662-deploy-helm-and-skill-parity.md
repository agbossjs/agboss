---
section: Added
issue: 1662
---

**`agboss deploy helm` generates deterministic Helm v2 charts from the validated Kubernetes deploy manifests** (#1662).
`agboss deploy helm [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>]`
validates the application against the same rules as `agboss deploy generate --target kubernetes`, writes `Chart.yaml`, `values.yaml`, `templates/_helpers.tpl`, templated `templates/*.yaml` (and `ROLLOUT.md` for non-SQLite stores), and annotates the migration Job with `pre-install,pre-upgrade` Helm hooks.
The shipped skill references and `skills-quiz-protocol.test.ts` now cover `agboss deploy helm`, `agboss pauses`, `agboss threads`, `app.simulate`, `agboss run --dry-run`, `GITHUB_STEP_SUMMARY`, and `agboss observability`, and remove duplicate `eval ui` rows from reference 11.
