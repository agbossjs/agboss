---
section: Added
issue: 1708
---

**A dry run answers an MCP facade tool and a typed A2A call instead of refusing them** (#1708, ADR-0046 amendment): with no
mock, an MCP facade tool is answered by a value made from the tool's `outputSchema` (as `tools/list` gave it), and a typed
`A2AClient.execute` — of a peer that reads as of one that writes — by a value of the contract's `output` DTO. Read or write alike — a facade says
nothing of either — the server's `tools/call` and the peer's `message/send` / `message/stream` are never made; discovery
(`initialize`, `tools/list`, the agent card) may still go live.

- Order: `mocks`, then synthesis, then refusal. A tool with no `outputSchema`, a schema the generator cannot meet
  (`pattern`, an unknown `format`, `$ref`, `allOf`, …) or a value the facade's own output check rejects is refused with
  `SimulationError.Refused`, naming the keyword and the mock to add. `onUnstubbedWrite: "fail"` and `agboss run --strict-dry-run`
  keep the refusal.
- The value is deterministic: `default`, `examples[0]`, `const`, `enum[0]`, else the smallest value meeting `minLength`,
  `minimum`, `minItems`, `required`, …; `date-time` and `date` come from the application's `Clock`, `uuid`, `email` and `uri`
  are fixed constants.
- Public fields: `SimulatedEffectEntry.effect?: "read" | "write" | "unknown"` (new type `SimulatedEffect`) — taken from the
  MCP tool's `readOnlyHint`; for an A2A call `"read"` when the peer declares `effect: "reads"`, else `"unknown"`; a label only, it
  changes nothing. A synthesized answer is listed with the existing `resolution: "schema-synthesized"` (no separate `tier` field)
  and counts in `summary.synthesizedOutputs`. `ToolInvocationContext.maxResultSize` (the tool's bound) is new, read by the facade.
- The schema is a remote server's word: `minLength`, `minItems`, `minProperties` and `maxLength` must be non-negative safe integers,
  and the size of the value is counted while it is made, nesting included, against the tool's `maxResultSize` (the tool's own,
  else `defaults.tools.maxResultSize`, else 128 KB); a schema whose `<keyword>` needs a larger value is refused before anything
  is allocated.
  `McpServerHandle.bind(caller, tools?)` takes the tools the server listed.
- A synthesized answer is never written to a VCR cassette or a shadow recording (it reaches no transport, and a dry run's A2A
  answer leaves no call record).
- Fixed: a dry run refused a call of a read-only A2A peer made through `execute` (the peer was looked up by the class, not
  its `@A2AAgent`).

No migration.
