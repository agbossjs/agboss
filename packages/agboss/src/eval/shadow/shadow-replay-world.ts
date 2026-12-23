import type { AppDeps } from "../../app/app-deps.js";
import type { BuiltApplication } from "../../application/create-app.js";
import { FileRepository } from "../../infrastructure/file.repository.js";
import type { ShadowProjection } from "./shadow-cassette.js";
import { seedStoredStubs, type ShadowFileStubs } from "./shadow-files.js";
import { writePastTurns, type ShadowPastTurn } from "./shadow-history.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";

/** What a replay's own world is made of beside its cassette (#1683): its files, its thread, the text of its lookup. */

/** The kept transcriptions of the record and of every child below it. */
export function transcriptsOf(tree: {
  readonly fileTranscripts?: Readonly<Record<string, string>> | undefined;
  readonly children: readonly {
    readonly fileTranscripts?: Readonly<Record<string, string>> | undefined;
    readonly children: readonly unknown[];
  }[];
}): Readonly<Record<string, string>> {
  return Object.assign(
    {},
    tree.fileTranscripts,
    ...tree.children.map((child) => transcriptsOf(child as typeof tree)),
  ) as Readonly<Record<string, string>>;
}

/** What a replay's world needs before its start runs: the lookup's text mask, the earlier turns' stored files and the thread. */
export async function preparedWorld(
  deps: AppDeps,
  built: BuiltApplication,
  parts: {
    readonly projection: ShadowProjection;
    readonly stubs: ShadowFileStubs;
    readonly past: readonly ShadowPastTurn[];
    readonly execution: ExecutionHistoryRecord;
  },
): Promise<void> {
  const record = parts.execution;
  // what the observability masks of the candidate's workflows show of a string: the other half of the lookup's domain
  const masks = built.workflows.map((one) => one.deps.pii?.observability);
  parts.projection.text = (text) => masks.reduce((shown, mask) => mask?.text(shown) ?? shown, text);
  // the earlier turns' files, as stored files of the turns' executions (what a history file is read from)
  await seedStoredStubs(
    deps.container.get(FileRepository),
    { tenantId: record.tenantId, now: built.infrastructure.clock.now() },
    parts.stubs.stored,
  );
  await writePastTurns(deps, record, parts.past);
}
