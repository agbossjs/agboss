---
section: Added
issue: 1664
---

**The control plane reads the reflections** (#1664): `GET /control/v1/reflections/summary`, `/hotspots`, `/anomalies` and `/samples/:executionId`, for
every role within its tenants, and `agboss reflect --remote <url>`. `summarize({ allTenants: true })` adds up every tenant's runs; over HTTP it is an
`admin`'s. Names, codes and numbers only: no text of a run and no owner of a thread.
