---
section: Changed
issue: 884
---

**An eval suite of a workflow no longer runs its actions, tools, MCP servers and A2A agents for real unless it says so**
(#884). In 0.1.3 every run and every variant of a case called them, attempt after attempt. `@EvalSuite({ start })` takes
`toolEvalMode`, `toolCassette` and `sandbox` now, as a suite of one node does. The default is `ToolEvalMode.Sandbox`: the real
code runs over the attempt's own stores and the fake services of `sandbox`, and only a `@ModelProvider`'s calls and the
trace export leave the process. The hooks of the application's services (`onInit`, `onStart`) still run once per command outside
any attempt (#1907). A suite that names a `toolCassette` answers every boundary from it
(`ToolCassetteCall.boundary` is `"tool"`, `"mcp"`, `"rag"`, `"action"`, `"a2a"` or `"channel"`), and `ToolEvalMode.Mock` from the
case's `given`. An action runs for real there only when it is
`effect: "read-only"` and its `deps` reach no write. A call that was refused fails the run (`eval.network-blocked`, `eval.cassette-miss`,
`eval.boundary-unstubbed`), also when the component caught the error. `ToolEvalMode.Live` is the real world, once: something that
is not read-only reached with `runs` or `--runs` above 1, variants, `--concurrency` above 1, or a comparison of several profiles
is `[eval.live-repeats-effect]`.
**Breaking: a suite whose workflow calls out fails until it lists fakes, names a `toolCassette` file (written by hand, no
command records one for a workflow yet) or declares
`toolEvalMode: ToolEvalMode.Live`.**
