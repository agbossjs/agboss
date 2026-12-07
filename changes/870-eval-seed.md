---
section: Added
issue: 870
---

**`agboss eval seed` drafts cases of a suite of one node at $0** (#870): `agboss eval seed [--suite <name>] [--from-cassette <path>] [--count <n>] [--out <file>]` writes `<suite>.eval-drafts.json` beside the suite (`kind: "agboss.eval-drafts"`) — drafts, never cases, so they gate nothing. `--from-cassette` turns each recorded visit of the node in a VCR cassette (an agent's tool calls and answer, a router's choice) into a draft with what was `observed` and no expectation (a cassette keeps request hashes, so a draft has no `input`: `needs: ["input"]`); the structural source gives an agent whose input is one DTO field its lowest valid input and one per bounded field at its upper bound, each checked by the DTO. A route of a router that no recorded run reaches is listed under `unresolved` and gets no draft. Model-free, no key, no spend. Not in this change (needs the approval ledger #1467): `eval review`, `eval approve`, `eval deprecate`, the draft → approved → stale → retired lifecycle. New names: `EvalDraftsFile` (internal), the `eval seed` subcommand.
