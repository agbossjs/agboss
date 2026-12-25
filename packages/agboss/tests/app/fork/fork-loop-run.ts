import type { ForkExecutionOutput, ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import type { ModelScript, WorkflowFixtures } from "../../../src/testing/index.js";
import type { ExecutionOutput } from "../../../src/app/execution-output.js";
import type { ExecutionOptions } from "../../../src/app/types.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { execute } from "../../helpers/flow.js";
import {
  approvedReply,
  changesReply,
  draftReply,
  DraftKitAgent,
  EditKitAgent,
  KitWorkflowStart,
  ReviewKitAgent,
  SHORTLIST,
} from "./fork-fixture.js";

/** A finished loop and the scripts of its agents. */
interface RanLoop {
  readonly source: ExecutionOutput;
  readonly draft: ModelScript<DraftKitAgent>;
  readonly review: ModelScript<ReviewKitAgent>;
  readonly edit: ModelScript<EditKitAgent>;
}

/** A finished loop (draft, review, edit, review, edit, review, send) and the scripts of the agents that ran it. */
export async function ranLoop(
  { app, mockModel }: Pick<WorkflowFixtures, "app" | "mockModel">,
  options: ExecutionOptions = {},
): Promise<RanLoop> {
  const draft = mockModel(DraftKitAgent).thenReturn(draftReply("d1"));
  const review = mockModel(ReviewKitAgent).thenReturn(
    changesReply("c1"),
    changesReply("c2"),
    approvedReply(),
  );
  const edit = mockModel(EditKitAgent).thenReturn(draftReply("d2"), draftReply("d3"));
  const source = await execute(app, KitWorkflowStart, SHORTLIST, {
    includeRecord: true,
    ...options,
  });
  return { source, draft, review, edit };
}

/** What an export of a thread without an owner is sealed with: `testWith` opens an application under the profile `test`. */
export const SCOPE = { environment: "test", ownerId: undefined } as const;

/** Drops every kept record, as their retention does: an export is then all that is left of an execution but its turn. */
export const expireHistory = (app: Pick<WorkflowFixtures["app"], "resolve">): Promise<number> =>
  app.resolve(ExecutionHistoryRepository).deleteExpired(new Date("9999-01-01T00:00:00.000Z"));

/**
 * Forks live, naming the effects the refusal of the first call lists: for a test about something else. That call is refused
 * before anything runs.
 */
export async function forkLive(
  app: WorkflowFixtures["app"],
  request: Omit<ForkExecutionRequest, "dryRun"> & { readonly tenantId?: string },
): Promise<ForkExecutionOutput> {
  const live = { ...request, dryRun: false } as const;
  return app.fork(live).catch((error: unknown) => {
    if (!(error instanceof ForkError.UnacknowledgedEffects)) throw error;
    return app.fork({ ...live, acknowledgeNonIdempotentEffects: error.effects });
  });
}
