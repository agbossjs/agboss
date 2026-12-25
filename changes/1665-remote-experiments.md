---
section: Added
issue: 1665
---

**Remote operator routes and `--remote` CLI for online experiments** (#1665, #1626): adds `/control/v1/experiments/*`
(`GET /experiments`, `GET /experiments/:experimentId`, `GET /experiments/:experimentId/gate`, `POST /experiments`,
`POST /experiments/:experimentId/reweight`, `/step`, `/promote`, `/abort`, `/close`), delegating directly to `app.experiments`
with no second logic. Enforces `operate` (`admin` for `build-split` or `tenantScope: "*"`), tenant allowlists, closed bodies
and queries, body size limits, pre-change audit entries without invalid values, typed `400`/`404`/`409` refusals for
`ExperimentError` codes raised before a write, and `mayHaveRun: true` on unexpected failures. Moves `experiments` from
`LocalOperatorSurface` to `OperatorSurface` in `@agboss/cli`, adds `remote-experiments.ts`, revives `oldestQueuedAt` as a
`Date`, maps `experiment.*` refusal codes to exit 4, and enables `--remote` on all `agboss experiments` subcommands (with
`--tenant` / `--all-tenants` on `experiments list`).
