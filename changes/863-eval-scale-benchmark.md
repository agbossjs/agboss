---
section: Added
issue: 863
---

**`npm run test:benchmark`: the `$0` benchmark of the replay cache at scale** (#863 AC2, #1480 decision 52): `benchmarks/eval-scale-fixture` is a workflow of ten agents (three in a line, two in a diamond, five in a line) on a deterministic model that lives in the fixture's file — no network, no key, no price — with 20 suites of 250 JSONL cases each (5 000 cases, 50 000 steps, 5 000 model-judge calls). The suites run into `.agboss/eval-cache/`, one prompt of the last agent is edited, and `agboss eval run --affected --replay-unchanged` must replay more than 80 % of the steps and of the judge's calls, or the script exits 1. It needs a built tree and takes minutes to hours by the machine's load; it is not in the unit run.
