import type { CliCode } from "./cli-codes.js";

const usage = (code: string, means: string, fix?: string): CliCode => ({
  code,
  kind: "usage",
  means,
  ...(fix === undefined ? {} : { fix }),
});

/** The usage failures of `agboss run` inputs, its local state and its pause resume (#998). */
export const RUN_CODES: readonly CliCode[] = [
  usage(
    "start.not-found",
    "the workflow has no start of that name",
    "agboss describe lists the starts",
  ),
  usage("start.required", "the application has several starts: name one", "--start <full name>"),
  usage("input.missing", "agboss run was given no task, --input or --input-file"),
  usage("input.twice", "agboss run was given more than one of <task>, --input and --input-file"),
  usage("input.not-json", "--input, --input-file or --decision is not valid JSON"),
  usage("input.file-not-found", "the file named by --input-file does not exist"),
  usage(
    "input.not-text",
    "the start does not take WorkflowStartTextDto: pass --input <json> or --input-file <file>",
  ),
  usage("input.invalid", "the input does not fit the chosen start's DTO"),
  usage(
    "run.state-link",
    ".agboss or .agboss/cli.sqlite is a symbolic link or non-regular path: local CLI state was not opened",
    "remove the symbolic link under .agboss/, or pass --ephemeral",
  ),
  usage(
    "run.state-unsafe",
    "the project folder is owned by another user or writable by others, or .agboss or .agboss/cli.sqlite is owned by another user or writable by its group or by others: local CLI state was not opened",
    "make the project folder yours and not world-writable (chmod o-w), and .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
  ),
  usage(
    "run.tenant-required",
    "the application declares a TenantContext subclass, so a run or pause resume must name a tenant",
    "pass --tenant <id> or --tenant '<json>'",
  ),
  usage(
    "run.context-invalid",
    "--tenant or --execution does not fit the application's declared TenantContext or ExecutionContext",
  ),
  usage(
    "run.decision-invalid",
    "--decision (or the caller field) does not fit the pause target's answer DTO",
  ),
  usage(
    "run.pause-unknown",
    "no pause with that id exists in the selected tenant",
    "check --pause <pauseId> and --tenant, and omit --ephemeral when resuming across invocations",
  ),
  usage(
    "run.pause-permission-denied",
    "the caller is not allowed to continue the thread or answer the pause",
    "pass matching --owner <ownerId> for an owned thread, or --answered-by <actor> for a Delegate channel pause",
  ),
  usage(
    "run.reply-uninterpretable",
    "the pause target has no @ChannelInterpreter or could not read --reply",
    "pass a typed JSON answer with --decision '<json>'",
  ),
  usage(
    "usage.option-requires-dry-run",
    "--strict-dry-run, --auto-approve or a --mock-* option was given without --dry-run",
    "add --dry-run, or drop the option",
  ),
  usage(
    "usage.option-conflict",
    "two options exclude each other: agboss run --dry-run with --pause (a resume is no run to simulate), or two of agboss executions fork",
    "drop one of them",
  ),
];
