import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string?])[],
): readonly CliCode[] =>
  rows.map(([code, means, fix]) => ({ code, kind, means, ...(fix === undefined ? {} : { fix }) }));

/** The failures of the Day-2 commands of a coding agent (#1625): inspect, rename, remove, test, mcp-cli. */
export const DAY2_CODES: readonly CliCode[] = [
  ...of("usage", [
    [
      "inspect.not-found",
      "no workflow or component of the application has this name, class name or file",
      "the error names the closest; agboss describe --json lists every name",
    ],
    [
      "refactor.not-found",
      "agboss rename / remove found no component or workflow with this name, class name or file",
      "the error names the closest; agboss inspect <name> shows one",
    ],
    [
      "refactor.invalid-name",
      "the new name is not a kebab-case name with the suffix of the component's kind (intake-agent, refund-tool)",
      "name it <words>-<kind>: agent, tool, action, router, workflow, ...",
    ],
    [
      "test.target-not-found",
      "agboss test: the target is no file, glob, component or workflow of the application",
      "the error names the closest; agboss describe --json lists every name",
    ],
    [
      "refactor.path-outside",
      "a file the change would write or delete is outside the project (absolute, climbing out with .., or through a symlink)",
      "nothing was written; check what named the path",
    ],
    [
      "refactor.ledger-invalid",
      "eval/approvals.jsonl contains a line that is not valid JSON; rename and remove refuse to edit anything",
      "repair or restore the corrupt line in eval/approvals.jsonl and retry",
    ],
    [
      "refactor.cassette-invalid",
      "a VCR cassette file is not valid JSON; rename refuses to edit anything",
      "repair or delete the corrupt cassette file and retry",
    ],
    [
      "target.ambiguous",
      "more than one component of the project answers to this name",
      "name the source file instead: the error lists them",
    ],
    ["mcp-cli.no-stdin", "mcp-cli has no stdin to read the client's requests from"],
  ]),
  ...of("conflict", [
    [
      "refactor.shared-file",
      "agboss remove would delete a file that holds other components too: nothing was written",
      "move the other components to their own files, or pass --keep-files",
    ],
  ]),
  ...of("language", [
    [
      "refactor.breaks-graph",
      "the project after the rename or removal does not pass agboss check: nothing was written",
      "the problems are in the error's details; keep the component, or remove what reads it first",
    ],
  ]),
  ...of("gate", [
    [
      "tests.failed",
      "agboss test: a test failed, a cassette no longer matches, a fuzz or crash-recovery run found a violation, or the run outlasted --timeout",
    ],
    [
      "test.missing",
      "agboss test: the component has no test",
      "agboss generate test <source file> writes a draft; a workflow needs none with --fuzz or --chaos",
    ],
    [
      "proof.sealed",
      "agboss test: the project's code tried to reach outside the sealed process of a proof with no test, while the application loaded",
      "connect in onStart or on the first call, not while the module loads; or write a test of the workflow",
    ],
    [
      "test.unproven",
      "agboss test: --fuzz or --chaos was asked for and nothing was verified by it",
      "name a workflow, or no target for every workflow of the application",
    ],
  ]),
  ...of("internal", [
    [
      "mcp-cli.no-envelope",
      "a tool call's command ended without its envelope: its process died, or the project's code ended it",
      "its output is on the server's stderr; run the same command in a terminal",
    ],
    [
      "mcp-cli.remote-missing",
      "the server was started with --remote and the process of a tool call was not told where: nothing was run, locally or remotely",
      "restart the server; if it happens again, report it: it is a defect of agboss",
    ],
    [
      "mcp-cli.input-ended",
      "the client closed the server's input before a tool call ran, or before it ended within --input-grace",
      "look at what the call did before it is repeated; a longer --input-grace waits longer for a call that runs",
    ],
    ["mcp-cli.cwd-not-found", "the cwd of a tool call is no folder", "leave cwd out, or name one"],
    [
      "mcp-cli.timeout",
      "a tool call outlasted mcp-cli's --call-timeout and was stopped, with its process group",
      "start the server with a longer --call-timeout, or ask for less",
    ],
    [
      "mcp-cli.output-too-large",
      "the envelope of a tool call is larger than a call may return",
      "ask for less: a filter, a page, one target",
    ],
  ]),
];
