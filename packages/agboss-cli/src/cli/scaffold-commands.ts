import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { EVAL_CASE_OPTIONS } from "./eval-case-options.js";
import { MIGRATE_COMMAND } from "./migrate-command.js";
import { APPLICATION, DRY_RUN, flag, text } from "./options.js";

export const SCAFFOLD_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  create: {
    category: "Scaffolding",
    summary: "a new project from a short questionnaire (alias c)",
    description:
      "Writes a new project: package.json, an application, its first workflow and tests, gates.yaml, eslint config and the skills. Asks a few questions on a terminal; --yes takes the defaults for anything not given (required without a terminal or with --json), so a coding agent asks the person first: how long data is kept, what a run may cost, which data is personal, where it runs. An existing file is a conflict (exit 4), never overwritten.",
    usage:
      'agboss create <name> [--agents "<name>-agent:role,…"] [--tools "<name>-agent:<name>-tool,…"] [--mcp …] [--rag …] [--yes] [--skip-install]',
    positionals: "<name> (the project: <name>-application, its first workflow <name>-workflow)",
    options: [
      text("agents", "<list>", 'full names and roles: "triage-agent:Sorts requests,…"'),
      text("tools", "<list>", 'tools per agent, full names: "answerer-agent:refund-tool,…"'),
      text("mcp", "<spec>", "none | filesystem:<dir> | command:<cmd>:<tool>"),
      text("rag", "<folder>", "none | a folder of notes to search"),
      flag("yes", "no questions: defaults for anything not given", { short: "y" }),
      flag("skip-install", "do not run npm install"),
      DRY_RUN,
    ],
    examples: [
      { command: "agboss create support --yes --skip-install --json" },
      { command: 'agboss create desk --agents "triage-agent:Sorts requests" --yes --dry-run' },
    ],
    layer: "scaffold",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "tty-optional",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.conflict],
    seeAlso: ["agboss generate", "agboss check"],
  },
  generate: {
    category: "Scaffolding",
    summary:
      "add a workflow, agent, router, arbiter, tool, action, service, channel, guardrail, PII policy, judge, eval suite, MCP server, knowledge base or OpenAPI tools, or draft tests for what has none (alias g)",
    description:
      "Adds one component and wires it into the project: the files it needs, the registration in the workflow and the application, and a test (a draft of todos for a component with behaviour: the project gate reports it as [test.incomplete] until it asserts something). generate test <src-file>… or --missing writes those drafts for components that have no test. An existing file is a conflict (exit 4) unless --force; --force keeps the wiring already in a file, --reset drops it. --dry-run shows the files and writes nothing.",
    usage:
      "agboss generate <workflow|agent|router|arbiter|tool|action|service|channel|guardrail|pii-policy|judge|eval-suite|mcp|rag|openapi|eval-case> <name> [--workflow <name>] [options] | agboss generate test (<src-file>… | --missing) [--dry-run]",
    positionals: "<kind> <name> (the full name: billing-agent, refund-tool, policies-rag, …)",
    options: [
      text("workflow", "<name>", "the workflow to add to, by its full name (desk-workflow)"),
      text(
        "agent",
        "<name>",
        "the agent, by its full name, that uses the tool / MCP tool / knowledge base; arbiter: an agent of the launch it judges",
      ),
      text("description", "<text>", "an agent's role, or what a router decides"),
      text(
        "template",
        "<reflection>",
        "workflow: reflection writes a workflow that reads the application's own hotspots (ReflectionService), with no agent and no model",
        { choices: ["reflection"] },
      ),
      text("dir", "<folder>", "mcp: a filesystem server over this folder"),
      text("command", "<cmd>", "mcp: a server started with this command (with --tool <name>)"),
      text("tool", "<name>", "mcp: the server's tool"),
      text("folder", "<dir>", "rag: the folder of notes"),
      text("target", "<class>", "channel: the @ToolApproval or @ExternalTask class it serves"),
      flag(
        "missing",
        "test: a draft test for every component the application reaches that has none (never over a file that exists)",
      ),
      text(
        "url",
        "<file|url>",
        "openapi: the OpenAPI 3 document — one tool per operation (with --agent)",
      ),
      text("operations", "<ids>", "openapi: only these operations (operationIds, comma-separated)"),
      text(
        "idempotency-header",
        "<Header-Name>",
        "openapi: the header that keys a POST/PATCH (besides Idempotency-Key and X-Idempotency-Key)",
      ),
      text(
        "timeout",
        "<ms>",
        "openapi: the longest a call of the generated client may take (default 30000)",
      ),
      text(
        "auth",
        "<kind>",
        "openapi: how the client authenticates: auto (from the document, the default), none, bearer, basic, api-key, oauth2-client-credentials, oidc-port or aws-sigv4 (AWS Signature Version 4, signed with @agboss/core/cloud)",
        {
          choices: [
            "auto",
            "none",
            "bearer",
            "basic",
            "api-key",
            "oauth2-client-credentials",
            "oidc-port",
            "aws-sigv4",
          ],
        },
      ),
      flag(
        "sync",
        "openapi: update the integration already generated for <name> from its document (--url, else the one it was made from): new operations added, changed ones updated, removed ones unwired and deleted",
      ),
      ...EVAL_CASE_OPTIONS,
      APPLICATION,
      flag(
        "force",
        "regenerate files that exist; the wiring in them (tools, rag, routes, …) is kept and reported, never doubled",
      ),
      flag("reset", "with --force: overwrite files that exist as generated, dropping their wiring"),
      DRY_RUN,
    ],
    examples: [
      { command: "agboss generate agent billing-agent --workflow desk-workflow --dry-run --json" },
      { command: "agboss generate tool refund-tool --agent billing-agent --json" },
      { command: "agboss generate workflow ops-reflect-workflow --template reflection --json" },
      { command: "agboss generate test --missing --dry-run --json" },
      {
        command:
          "agboss generate eval-case refund-case --from-execution ex-123 --suite refunds-eval-suite",
      },
    ],
    layer: "scaffold",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
    seeAlso: ["agboss create", "agboss check"],
  },
  migrate: MIGRATE_COMMAND,
  help: {
    category: "Language & Verification",
    summary: "this list, or one command's options",
    description:
      "The commands by group, one command's options and examples, or — with --json — the whole schema (every field of every command, and the versions of the CLI, @agboss/core and the skills) in one offline call.",
    usage: "agboss help [<command> [<subcommand>]] [--json]",
    positionals: "[<command> [<subcommand>]]",
    options: [],
    examples: [
      { command: "agboss help --json", description: "every command, for an agent" },
      { command: "agboss help eval review --json" },
    ],
    layer: "language",
    cost: "free",
    network: "offline",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss explain <code>"],
  },
};
