---
section: Added
issue: 1664
---

**`agboss eval certify --suite <name> --out <dir>`** (#1664) writes the certificates that `scoreSample` asks for: the strict Judge Gate over a suite's
model judges, one `<judge>.<workflow>.json` for each reliable one. It always calls the models (`--max-spend`, `--max-tokens`). A judge that fails gets no
file and loses its older one (exit 8). Only a judge declared as `@Judge({ model, prompt })` can be certified.
`judgeCertificateIn(file)` reads one and never throws: a missing, unreadable or damaged file is refused by the build, the start and `scoreSample`.

**A certificate that no longer fits shows before production scores** (#1664): `agboss build` ends with `build.judge-certificate` (exit 3) and `createApp` refuses to start
(`reflection.judge-refused`). An application without live judges, or whose judges are not certified yet, starts as before. `Reflection.periodic({ maxCertificateAge })` sets
an age limit; unset, a certificate does not expire.
