import { Timeout, type ExecutionTreeQuery } from "@agboss/core";
import { CliError } from "../cli/errors.js";
import type { OperatorSurface } from "./operator-surface.js";
import { encoded, foundOr404, type Calls } from "./remote-calls.js";
import { experimentCalls } from "./remote-experiments.js";
import { reflectionCalls } from "./remote-reflection.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/**
 * The operator surface on a remote control plane (#1626): the same calls the commands make of the local one, each one
 * HTTP request. The operator is the token's: what `--actor` says goes as the actor the user expects to be, and the
 * server refuses a mismatch before it runs anything.
 */

type Expected = { readonly id: string; readonly orgId?: string | undefined } | undefined;

const actorOf = (caller: { readonly actor?: Expected }): Expected => caller.actor;

/**
 * A pause is changed as the operator: a remote call names no owner to answer it as. `--any-assignee` goes with the call, and the
 * control plane takes it from a token that was granted `override-assignee`. `--any-org` it takes from nobody: refused here and not
 * dropped, so nobody thinks that it was passed on.
 */
function asOperator(request: object, caller: { readonly ownerId?: string | undefined }): void {
  if (Reflect.get(request, "anyOrg") === true)
    throw new CliError(
      "usage",
      "remote.option-unsupported",
      "--any-org is not taken remotely: the control plane holds a reassignment to the pause's organisation",
    );
  if (caller.ownerId !== undefined)
    throw new CliError(
      "usage",
      "remote.owner-unsupported",
      "--owner is not taken remotely: the operator is the token's, and a pause is changed as the operator",
    );
}

/** What every change of a pause says of its caller: the tenant, and the override when it asks for one. */
const callerFields = (caller: {
  readonly tenantId?: string | undefined;
  readonly anyAssignee?: boolean | undefined;
}) => ({
  tenantId: caller.tenantId,
  ...(caller.anyAssignee === true ? { anyAssignee: true } : {}),
});

const pause = (pauseId: string, verb: string) => `/pauses/${encoded(pauseId)}/${verb}`;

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
        ...callerFields(caller),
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
      body: bodyOf({ ...callerFields(caller), ...change }),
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
        ...callerFields(caller),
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
  getExecution: (executionId, options) =>
    foundOr404(client, {
      method: "GET",
      path: `/executions/${encoded(executionId)}`,
      query: paramsOf(options),
    }),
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
  reflection: reflectionCalls(client),
  experiments: experimentCalls(client),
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
