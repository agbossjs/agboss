/** The Day-2 commands of a coding agent (#1625): inspect, rename, remove, test and mcp-cli. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { REMOTE_OPTIONS } from "./operator-option-specs.js";
import { APPLICATION, DRY_RUN, flag, PROFILE, text } from "./options.js";

const WORKFLOW = text(
  "workflow",
  "<name>",
  "the workflow the target is in, when several workflows have a component of that name",
);

export const DAY2_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  inspect: {
    category: "Language & Verification",
    summary: "one workflow or component: its edges, Path scope, bounds, tests, evals and cassettes",
    description:
      "Reads one target of the application and prints a compact slice of it (1 to 3 KB, never the other workflows): for a component its placements with the incoming and outgoing flow edges, the .onError handler, the Path scope slots it reads (current, maybe or outdated, with their producers) and writes, its prompt and schema hashes, input and output shapes, effect, resolved bounds, the tests that cover it, the eval cases and intents that name it and the VCR cassettes that hold it (stale or not); for a workflow its flow, starts, finishes, nodes and worst case. The target is a kebab-case name, a class name or a source file. Needs no key and calls no model; an unknown target is exit 2 with the closest name.",
    usage:
      "agboss inspect <target> [--workflow <name>] [--profile <list>] [--application <path>] [--json]",
    positionals: "<target> (a workflow or component name, a class name, or a source file)",
    options: [WORKFLOW, PROFILE, APPLICATION],
    examples: [
      { command: "agboss inspect refund-tool --json" },
      { command: "agboss inspect BillingAgent --workflow billing-workflow" },
    ],
    layer: "language",
    cost: "free",
    network: "offline",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss describe", "agboss rename", "agboss remove"],
  },
  rename: {
    category: "Scaffolding",
    summary: "rename a component or workflow in the source, its files, its flow and its cassettes",
    description:
      "Renames one component (agent, tool, action, router, ...) or workflow in memory first: the class and every resolved reference to it, the decorator name, the sibling prompt and importing test files with their relative imports, the wiring in @Application, @Workflow, @Agent and @Router, the component keys of the VCR cassettes (canonical JSON), and the unsigned draft intent files. With --workflow or when two components share a name, cassettes and intents that cannot be told apart by component name alone are left untouched and listed in checkByHand, along with files using aliased or default imports of the target. The edited project is checked (agboss check) before a byte is written; a rename that breaks it is exit 3 and writes nothing. Corrupt ledgers, corrupt cassettes and symlinks at any path segment (including symlinked cassettes) stop the command before any write. eval/approvals.jsonl and signed intents are never edited. Needs --dry-run or --yes.",
    usage:
      "agboss rename <target> <newName> (--dry-run | --yes) [--workflow <name>] [--application <path>] [--json]",
    positionals: "<target> <newName> (the current and the new kebab-case name)",
    options: [WORKFLOW, DRY_RUN, flag("yes", "apply the rename"), APPLICATION],
    examples: [
      { command: "agboss rename triage-agent intake-agent --dry-run --json" },
      { command: "agboss rename triage-agent intake-agent --yes --json" },
    ],
    layer: "scaffold",
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
    seeAlso: ["agboss inspect", "agboss check", "agboss eval review"],
  },
  remove: {
    category: "Scaffolding",
    summary: "unwire a component from the application and delete its files",
    description:
      "Removes one component chosen by resolved symbol (with --workflow, refuses exit 3 if used outside that workflow): unwires only that symbol from @Application, @Workflow, @Agent, @Router and flow side routes, and deletes its source, prompt and dedicated importing tests (a test referencing another component stays) unless --keep-files. Files using aliased or default imports are listed in checkByHand. The edited project is checked (agboss check) before a byte is written: a removal that breaks a Path scope slot, leaves a route dangling or orphans a compensation is exit 3 (refactor.breaks-graph) with the exact problems, and nothing is written or deleted. Corrupt ledgers and symlinks at any path segment stop the command before any write. eval/approvals.jsonl is never edited; stale signed approvals are listed in staleApprovals. Needs --dry-run or --yes.",
    usage:
      "agboss remove <target> [--workflow <name>] [--keep-files] (--dry-run | --yes) [--application <path>] [--json]",
    positionals: "<target> (a component name, a class name, or a source file)",
    options: [
      WORKFLOW,
      flag("keep-files", "unwire only: keep the component's source, prompt and test files"),
      DRY_RUN,
      flag("yes", "apply the removal"),
      APPLICATION,
    ],
    examples: [
      { command: "agboss remove refund-tool --dry-run --json" },
      { command: "agboss remove refund-tool --yes --json" },
    ],
    layer: "scaffold",
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
    seeAlso: ["agboss inspect", "agboss rename", "agboss check"],
  },
  test: {
    category: "Testing & Eval",
    summary: "run the project's tests; one JSON envelope instead of the runner's output",
    description:
      "Runs the project's vitest tests and reports them as an agboss envelope: per-file counts and, for each failure, the file, the test, the message and a cassette diff when a VCR cassette no longer matches. A target is a file or a glob, or a component or workflow name resolved to the tests that cover it. A component with no test is exit 7 (test.missing) and a target that is neither is exit 2. --vcr sets AGBOSS_VCR_MODE for the run: replay answers from the cassettes; record, auto, record-stale and update-missing can call live models and write cassettes into the repository. --vcr-node records only that component anew (AGBOSS_VCR_TARGETS). --fuzz sets AGBOSS_FUZZ=1 and --chaos AGBOSS_CHAOS=1 so the suites that run fuzzWorkflowPaths and verifyCrashRecovery (@agboss/core/testing) run; --seed <n> sets AGBOSS_FUZZ_SEED, so the same seed gives the same paths. What those runs found (seed, paths, edges, violations with their codes) is in the envelope as result.fuzz and result.chaos, and a violation is exit 7 (tests.failed). A workflow no test covers needs none with --fuzz or --chaos, and one that no suite that ran proved is proved beside them (of every workflow of the application when no target is given): a suite answers for the workflows it runs, no other; a flag nothing answered is exit 7 (test.unproven). The application is then loaded in a sealed process of its own: the test profile or the one --profile names (result.profile), every listed store replaced by the in-memory one, no network, no other process, files written in a temporary folder only, no variable of the shell but the harmless ones; an attempt to reach out, to write elsewhere or to load a native addon is a failure (proof.sealed). There the workflow is fuzzed, or each of its starts run on a generated input with the actions' own code and its recovery verified, one path per start, which the seed varies; a workflow with no Idempotency seam has nothing to verify (nothingToVerify in its run, and a warning; no failure), one whose seam the run did not reach is a violation (chaos.no-idempotency-seams). Exit 0 when everything passes, 7 (tests.failed) when anything fails.",
    usage:
      "agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>] [--fuzz] [--chaos] [--seed <n>] [--timeout <ms>] [--profile <list>] [--application <path>] [--json]",
    positionals: "[<target…>] (a test file, a glob, or a component or workflow name)",
    options: [
      text(
        "vcr",
        "<mode>",
        "the cassette mode of the run: replay, record, auto, record-stale or update-missing (default: the tests' own)",
        { choices: ["replay", "record", "auto", "record-stale", "update-missing"] },
      ),
      text(
        "vcr-node",
        "<name>",
        "re-record only this component's interactions (AGBOSS_VCR_TARGETS)",
      ),
      flag(
        "fuzz",
        "run the fuzz suites (AGBOSS_FUZZ=1), or fuzz the workflows that no test fuzzes; the summaries are result.fuzz",
      ),
      flag(
        "chaos",
        "run the crash-recovery suites (AGBOSS_CHAOS=1), or verify the recovery of the workflows that no test verifies, running their actions' own code unmocked in a sealed process; the summaries are result.chaos",
      ),
      text("seed", "<n>", "the fuzzers' seed, a whole number from 0 (AGBOSS_FUZZ_SEED)"),
      text("timeout", "<ms>", "end the run after this many milliseconds (exit 7, tests.failed)"),
      {
        ...PROFILE,
        help: 'the profiles of src/config/<name>.config.ts|yaml the tests that name none (AGBOSS_TEST_PROFILE) and the proofs of --fuzz and --chaos run on: one name, or a,b / a+b (default test); its settings apply, a storage it names is not opened, and a test with storage: "listed" has to name its own',
      },
      APPLICATION,
    ],
    examples: [
      { command: "agboss test --json" },
      { command: "agboss test intake-agent --vcr replay --json" },
      { command: "agboss test --fuzz --seed 42 --json" },
      { command: "agboss test --chaos --json" },
      { command: "agboss test billing-workflow --fuzz --chaos --json" },
      { command: "agboss test intake-agent --vcr update-missing --vcr-node intake-agent --json" },
    ],
    layer: "project-gate",
    cost: "llm",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.gate],
    environmentVariables: [
      { name: "AGBOSS_VCR_MODE", description: "set by --vcr: the cassette mode the tests read" },
      { name: "AGBOSS_FUZZ", description: "set by --fuzz: the fuzz suites run" },
      { name: "AGBOSS_FUZZ_SEED", description: "set by --seed: the seed of the fuzzers" },
      { name: "AGBOSS_CHAOS", description: "set by --chaos: the crash-recovery suites run" },
      {
        name: "AGBOSS_VCR_TARGETS",
        description: "set by --vcr-node: the component to record anew",
      },
    ],
    seeAlso: ["agboss generate test", "agboss gate run"],
  },
  "mcp-cli": {
    category: "Runtime & Operations",
    summary: "every headless command of agboss as an MCP tool server on stdio",
    description:
      "Serves the CLI to an agent as typed tool calls over MCP (JSON-RPC 2.0, one message per line on stdin and stdout): tools/list returns one tool per command (agboss_check, agboss_inspect, agboss_pauses_list, ...) with an input schema read from the command's options, and tools/call runs the command without a shell, on the code as it is on disk (in a fresh process that ends with the call, when the client cancels it and after --call-timeout), and returns its envelope. A call sees the variables the project names, not the whole environment of the server. Nothing but protocol is ever written to stdout. chat, dev, studio, eval ui, hub ui, executions watch and the commands that need a hardware-key touch are not tools. --read-only lists only the commands that change nothing. With --remote the tools are the operator commands alone, all against that instance's control plane and as the token's principal: the URL and the token are read once at the start and no call can name another. AGBOSS_REMOTE_URL alone does not make the server remote: it says on stderr that it ignores it. Runs until stdin closes: calls that wait are then refused, the running ones have --input-grace to end; stdout is protocol whatever --json says.",
    usage:
      "agboss mcp-cli [--cwd <dir>] [--read-only] [--remote <url> [--token-env <VAR>|--token-file <path>] [--allow-insecure-http]] [--call-timeout <ms>] [--stop-grace <ms>] [--drain <ms>] [--input-grace <ms>]",
    options: [
      text("cwd", "<dir>", "the project the tools work in (default: the current directory)"),
      text(
        "remote",
        "<url>",
        "serve the operator commands against the control plane of a running instance",
      ),
      // stdin is the protocol's: the token is never read from it
      ...REMOTE_OPTIONS.filter(({ name }) => name !== "remote" && name !== "token-stdin"),
      flag("read-only", "list and run only the commands that change nothing"),
      {
        ...text("call-timeout", "<ms>", "end a call after this many milliseconds"),
        default: "1800000",
      },
      {
        ...text(
          "stop-grace",
          "<ms>",
          "how long a call that is told to stop has to end by itself, with its process group, before it is killed",
        ),
        default: "2000",
      },
      {
        ...text(
          "drain",
          "<ms>",
          "how long the output of a call that is done may stay open: a daemon it left behind can hold it for good",
        ),
        default: "1000",
      },
      {
        ...text(
          "input-grace",
          "<ms>",
          "how long a running call has to end once the client has closed stdin; a call that waits then never runs",
        ),
        default: "5000",
      },
    ],
    examples: [
      { command: "agboss mcp-cli --read-only --json" },
      { command: "agboss mcp-cli --cwd ." },
      { command: "agboss mcp-cli --read-only --remote https://agents.example" },
    ],
    layer: "operations",
    cost: "free",
    network: "optional",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss help --json"],
  },
};
