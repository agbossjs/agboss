---
section: Fixed
issue: 1609
---

**Defects of the CLI found before the release** (#1609). A project `agboss create` writes now runs on its `.env`: its application variables are
`PII_SECRET`, `IDEMPOTENCY_SECRET` and `SQLITE_PATH`, out of the `AGBOSS_` prefix `.env` may not set. `agboss generate openapi --sync` keeps
`--idempotency-header` (a keyed write no longer turns into an unkeyed one) and a tool's hand-set `timeout`, `toolInterceptors` and
`excludeToolInterceptors`; the generated client passes the project's lint. `agboss erase tenant` needs `--tenant`. `agboss remove` refuses a file that
holds other components and deletes a component's test that runs it on the application; `agboss rename` follows the names in `package.json` scripts.
`agboss pauses reassign|timeout --remote` takes working time (`2wd`), and their `--dry-run` registers no build.
`agboss generate openapi` adds no `IDEMPOTENCY_SECRET` to a storage that already names a secret; `agboss rename` refuses a `package.json` script name
that exists and keeps the file's indentation; a router of `generate workflow` / `generate router` names the application's decision-model provider;
`agboss remove` deletes a component's test that also uses its dependencies, and reports one it keeps.
