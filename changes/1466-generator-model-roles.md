---
section: Fixed
issue: 1466
---

**`agboss eval seed-judge` and `eval variants` ask the model of a role** (#1466): `--model fast`, a judge's role and no model at
all were sent to the provider as `fast` or `default`. They now ask the model that the provider, `--provider` when given, names
for the role; without a provider on the judge or the suite, the application's is asked. The same-family warning compares those
names.
