---
section: Added
issue: 1527
---

**Trusted mid-loop guidance and untrusted tool data in an agent's loop** (#1527): a `@Tool` declines
a call with `ToolRefusal.of({ reason, guide? })` (returned or thrown; `ToolCallStatus.Refused`, never
an error) or attaches advice to a valid output with `withToolGuide(output, guide)` — the output DTO
stays pure for every reader; a `@ToolInterceptor` adds `ToolCallDecision.allow({ guide })` (kept with
the prepared call across an approval's pause and a resume on another instance) and reads failures and
refusals with `@AfterToolError(Tool)` / `afterAnyToolError(error)` (`ToolErrorContext`: `kind`,
`message`, `isRemote`), returning `{ message, guide? }` or `ToolCallDecision.block(reason)`. The model
reads each guide once, inside `<system-reminder token="…">` with the run's own token (minted from the
application's `IdGenerator` at the first guide and announced in the system prompt from then on), and
every tool result after it as `<tool-data origin status>`; frame tags inside tool data are always
neutralized. A loop with no guide reads byte for byte as before. `@Tool({ parameterPrompts,
preferInstead })` lays the tool's own words over a shared input DTO's parameter descriptions and names
sibling tools to prefer; `agboss check` refuses a sibling the agent does not bind
(`[tool.missing-preferred-tool]`) and a key no input field has (`[tool.unknown-parameter-prompt]`);
both are in `configHash`, the manifest's `<workflow>/tool:<name>` prompt slot and `agboss describe`.
The agent loop's frame texts changed, so every workflow's `configHash` changes once on upgrade.
A tool's outcome (`app.runTool`, `ToolOutput`) gains the variant `{ kind: "refused", reason, guide? }`:
code that narrows on `kind` handles it beside `ok` and `error`.
