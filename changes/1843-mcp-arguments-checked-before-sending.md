---
section: Added
issue: 1843
---

**An MCP call's arguments are checked against the server's `inputSchema` before it is sent** (#1843): a
server that refuses them itself proves nothing (`-32602` comes after the work too), so the call was of unknown
outcome. Now it does not leave: `McpError.Unavailable` with `isNotExecuted: true`, and the model that wrote the
arguments reads which field breaks which rule, never the value. Dialects 2020-12, draft-07 and draft-06. No
expression of a server runs in your process: `pattern`, `patternProperties`, `format`, `uniqueItems`, `multipleOf`, `$dynamicRef` and `unevaluated…`
are left to the server. A schema of another dialect, one that does not compile, a check that takes too many steps, or arguments of more than 20,000 characters
stop no call: the log says once per tool that such calls go out unchecked (`mcp.arguments-unchecked`). `ajv`, which the MCP SDK brings already, is
a dependency of `@agboss/core` of its own.
