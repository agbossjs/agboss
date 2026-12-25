import type { CliCode } from "./cli-codes.js";

const usage = (code: string, means: string, fix?: string): CliCode => ({
  code,
  kind: "usage",
  means,
  ...(fix === undefined ? {} : { fix }),
});

/** Usage errors of the commands that show the application's data and scaffolds (hub, rag, records, scaffold). */
export const INSPECT_USAGE_CODES: readonly CliCode[] = [
  usage("hub.report-too-large", "the mesh is too large for one HTML page"),
  usage("rag.not-found", "the application has no knowledge base of that name"),
  usage("rag.scope-required", "an Owner or Custom knowledge base needs --scope"),
  usage("rag.tenant-required", "a knowledge base that is not Shared needs --tenant"),
  usage(
    "records.ambiguous-execution",
    "more than one record has that execution id: of two tenants, or twice in a --records file",
    "add --tenant <id>",
  ),
  usage("records.tenant-required", "the command needs --tenant <id> (or --all-tenants)"),
  usage("scaffold.usage", "the scaffold was asked for something it cannot write"),
];
