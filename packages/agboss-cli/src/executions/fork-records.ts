import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExportedExecutionRecord } from "@agboss/core";
import { textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { recordsOfFile } from "../eval/mine-records.js";
import { notFound } from "../executions-shared.js";
import { FORK } from "./fork-request.js";

/**
 * Where the records of a fork come from when it is not the application's own stores (#1621): the source and, for its
 * memory, the earlier executions of its thread. A file is one such source (`--records`); a control plane (#1626,
 * `--remote <url>`: `GET /control/v1/executions/:id` and the thread's earlier ones) is another behind this same type.
 * Either way the fork runs here, and a record is data: it never says who may read it. A live fork takes a file's record only
 * under the application's seal; one read from a control plane stays a dry run.
 */
export type ForkRecordsReader = (source: {
  readonly executionId: string;
  readonly tenantId: string | undefined;
}) => Promise<readonly ExportedExecutionRecord[]>;

/** The records of an export (`agboss executions export`), once it holds the source exactly one time. */
const recordsIn =
  (path: string, file: string): ForkRecordsReader =>
  ({ executionId, tenantId }) => {
    const records = [...recordsOfFile(file)].filter(
      (one) => tenantId === undefined || one.tenantId === tenantId,
    );
    const found = records.filter((one) => one.executionId === executionId);
    if (found.length === 0) throw notFound(executionId);
    if (found.length > 1)
      throw usageError(
        FORK,
        "records.ambiguous-execution",
        `${path} holds this execution ${String(found.length)} times: name its tenant with --tenant <id>, or export it once`,
      );
    return Promise.resolve(records);
  };

/** The reader the options name; `undefined` for the application's own stores. */
export function recordsReaderOf(context: CommandContext): ForkRecordsReader | undefined {
  const path = textOption(context.values, "records");
  if (path === undefined) return undefined;
  const file = resolve(context.io.cwd, path);
  if (!existsSync(file))
    throw usageError(FORK, "input.file-not-found", `option --records: ${path} does not exist`);
  return recordsIn(path, file);
}
