import { Timeout, type ExecutionTreeQuery } from "@agboss/core";
import { CliError } from "../cli/errors.js";
import type { OperatorSurface } from "./operator-surface.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/**
 * The operator surface on a remote control plane (#1626): the same calls the commands make of the local one, each one
 * HTTP request. The operator is the token's: what `--actor` says goes as the actor the user expects to be, and the
 * server refuses a mismatch before it runs anything.
 */

type Expected = { readonly id: string; readonly orgId?: string | undefined } | undefined;

const actorOf = (caller: { readonly actor?: Expected }): Expected => caller.actor;

/** What would override a pause's assignees or its organisation (#1520), and the option that says it. */
const OVERRIDES = [
  ["anyAssignee", "--any-assignee"],
  ["anyOrg", "--any-org"],
] as const;

/**
 * A pause is changed as the operator: a remote call names no owner to answer it as, and no override. The control plane
 * takes neither; an override is refused here and not dropped, so nobody thinks that it was passed on.
 */
function asOperator(request: object, caller: { readonly ownerId?: string | undefined }): void {
  for (const [name, option] of OVERRIDES)
    if (Reflect.get(caller, name) === true || Reflect.get(request, name) === true)
      throw new CliError(
        "usage",
        "remote.option-unsupported",
        `${option} is not taken remotely: the control plane holds an operator to the pause's assignees and organisation`,
      );
  if (caller.ownerId !== undefined)
    throw new CliError(
      "usage",
      "remote.owner-unsupported",
      "--owner is not taken remotely: the operator is the token's, and a pause is changed as the operator",
    );
}

/** `GET /executions/:id` for an id that holds nothing is `404 records.not-found`: the local surface says `undefined`. */
const isAbsent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  JSON.stringify(Reflect.get(error, "advice") ?? {}).includes("records.not-found");

const encoded = encodeURIComponent;
const pause = (pauseId: string, verb: string) => `/pauses/${encoded(pauseId)}/${verb}`;

type Calls<TName extends keyof OperatorSurface> = Pick<OperatorSurface, TName>;

const pauseCalls = (
  client: RemoteClient,
): Calls<"listPauses" | "answerPause" | "reassignPause" | "setPauseTimeout"> => ({
  listPauses: (query) => client.call({ method: "GET", path: "/pauses", query: paramsOf(query) }),
  answerPause: (request, caller) => {
    const { pauseId, ...answer } = request;
    asOperator(request, caller);
    return client.call({
      method: "POST",
      path: pause(pauseId, "answer"),
      expectedActor: actorOf(caller),
      body: bodyOf({
        tenantId: caller.tenantId,
        includeRecord: Reflect.get(caller, "includeRecord"),
        ...answer,
      }),
    });
  },
  reassignPause: (request, caller) => {
    const { pauseId, ...change } = request;
    asOperator(request, caller);
    return client.call({
      method: "POST",
      path: pause(pauseId, "reassign"),
      expectedActor: actorOf(caller),
      body: bodyOf({ tenantId: caller.tenantId, ...change }),
    });
  },
  setPauseTimeout: (request, caller) => {
    const { pauseId, timeout, ...rest } = request;
    asOperator(request, caller);
    return client.call({
      method: "POST",
      path: pause(pauseId, "timeout"),
      expectedActor: actorOf(caller),
      body: bodyOf({
        tenantId: caller.tenantId,
        ...rest,
        ...(timeout === Timeout.None ? { clear: true } : { timeout }),
      }),
    });
  },
});

const threadCalls = (
  client: RemoteClient,
): Calls<"cancelThread" | "stopThread" | "pauseThread" | "unpauseThread" | "getThreadHistory"> => ({
  cancelThread: (threadId, options) => thread0(client, threadId, "cancel", options, "cancel"),
  stopThread: (threadId, options) => thread0(client, threadId, "stop", options, "stop"),
  pauseThread: (threadId, options) => thread0(client, threadId, "pause", options),
  unpauseThread: (threadId, options) => thread0(client, threadId, "unpause", options),
  getThreadHistory: (threadId, options) =>
    client.call({
      method: "GET",
      path: `/threads/${encoded(threadId)}/history`,
      query: paramsOf(options),
    }),
});

/** What a root execution's tree recorded, of one kind. */
const readOfTree = (tree: ExecutionTreeQuery, kind: "audit" | "outbound"): RemoteCall => ({
  method: "GET",
  path: `/executions/${encoded(tree.rootExecutionId)}/${kind}`,
  query: { tenantId: tree.tenantId },
});

const executionCalls = (
  client: RemoteClient,
): Calls<"listExecutions" | "getExecution" | "recordFeedback"> => ({
  listExecutions: (query) =>
    client.call({
      method: "GET",
      path: "/executions",
      query: paramsOf({ ...query, compact: false }),
    }),
  getExecution: async (executionId, options) => {
    try {
      return await client.call({
        method: "GET",
        path: `/executions/${encoded(executionId)}`,
        query: paramsOf(options),
      });
    } catch (error) {
      if (isAbsent(error)) return undefined;
      throw error;
    }
  },
  recordFeedback: (request) => {
    const { executionId, ...feedback } = request;
    return client.call({
      method: "POST",
      path: `/executions/${encoded(executionId)}/feedback`,
      check: { command: "executions get", id: executionId },
      body: bodyOf(feedback),
    });
  },
});

/** The audit log, and the calls that left the system. */
const recordedCalls = (
  client: RemoteClient,
): Calls<
  "getAuditLog" | "getOutboundCalls" | "getPendingOutboundCalls" | "settleOutboundCall"
> => ({
  getAuditLog: (tree) => client.call(readOfTree(tree, "audit")),
  getOutboundCalls: (tree) => client.call(readOfTree(tree, "outbound")),
  getPendingOutboundCalls: (query) =>
    client.call({ method: "GET", path: "/executions/pending-outbound", query: paramsOf(query) }),
  settleOutboundCall: (request) => {
    const { id, actor, ...settling } = request;
    return client.call({
      method: "POST",
      path: `/outbound-calls/${encoded(id)}/settle`,
      check: { command: "executions pending-outbound" },
      command: "settle",
      expectedActor: actor,
      body: bodyOf(settling),
    });
  },
});

export const remoteSurfaceOf = (client: RemoteClient): OperatorSurface => ({
  mode: "remote",
  ...pauseCalls(client),
  ...threadCalls(client),
  ...executionCalls(client),
  ...recordedCalls(client),
  checkHealth: (probe) => client.call({ method: "GET", path: "/health", query: { probe } }),
  close: () => Promise.resolve(),
});

/** A change of a thread: its verb, the owner it names, what `--actor` expects. */
function thread0(
  client: RemoteClient,
  threadId: string,
  verb: string,
  options: object & { readonly actor?: Expected },
  command?: "stop" | "cancel",
): Promise<never> {
  const { actor, ...fields } = options;
  return client.call({
    method: "POST",
    path: `/threads/${encoded(threadId)}/${verb}`,
    check: { command: "threads history", id: threadId },
    expectedActor: actor,
    body: bodyOf(fields),
    ...(command === undefined ? {} : { command }),
  });
}
