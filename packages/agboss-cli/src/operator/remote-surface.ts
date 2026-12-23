import type { OperatorSurface, TenantScope } from "./operator-surface.js";
import type { RemoteClient } from "./remote-client.js";

/**
 * The operator surface on a remote control plane (#1626): the same calls the commands make of the local one, each one
 * HTTP request. The operator is the token's: what `--actor` says goes as the actor the user expects to be, and the
 * server refuses a mismatch before it runs anything.
 */

type Query = Readonly<Record<string, unknown>>;

/** A value as a query parameter: an instant as ISO text, a list as repeated names; nothing for an absent one. */
const param = (value: unknown): string | number | boolean | readonly string[] | undefined => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(String);
  return value === undefined || value === null ? undefined : (value as string | number | boolean);
};

const paramsOf = (query: Query) =>
  Object.fromEntries(Object.entries(query).map(([name, value]) => [name, param(value)]));

/** The fields of a request that are given, as a body. */
const bodyOf = (fields: Query): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

const actorOf = (caller: {
  readonly actor?: { readonly id: string } | undefined;
}): string | undefined => caller.actor?.id;

/** `GET /executions/:id` for an id that holds nothing is `404 records.not-found`: the local surface says `undefined`. */
const isAbsent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  JSON.stringify(Reflect.get(error, "advice") ?? {}).includes("records.not-found");

export function remoteSurfaceOf(client: RemoteClient): OperatorSurface {
  const encoded = encodeURIComponent;
  const thread = (threadId: string, verb: string) => `/threads/${encoded(threadId)}/${verb}`;
  const pause = (pauseId: string, verb: string) => `/pauses/${encoded(pauseId)}/${verb}`;
  return {
    mode: "remote",
    listPauses: (query: Query & TenantScope) =>
      client.call({ method: "GET", path: "/pauses", query: paramsOf(query) }),
    answerPause: (request, caller) => {
      const { pauseId, ...answer } = request;
      return client.call({
        method: "POST",
        path: pause(pauseId, "answer"),
        expectedActor: actorOf(caller),
        body: bodyOf({
          tenantId: caller.tenantId,
          ownerId: caller.ownerId,
          includeRecord: Reflect.get(caller, "includeRecord"),
          ...answer,
        }),
      });
    },
    reassignPause: (request, caller) => {
      const { pauseId, ...change } = request;
      return client.call({
        method: "POST",
        path: pause(pauseId, "reassign"),
        expectedActor: actorOf(caller),
        body: bodyOf({ tenantId: caller.tenantId, ownerId: caller.ownerId, ...change }),
      });
    },
    setPauseTimeout: (request, caller) => {
      const { pauseId, timeout, ...rest } = request;
      return client.call({
        method: "POST",
        path: pause(pauseId, "timeout"),
        expectedActor: actorOf(caller),
        body: bodyOf({
          tenantId: caller.tenantId,
          ownerId: caller.ownerId,
          ...rest,
          ...(timeout === "none" ? { clear: true } : { timeout }),
        }),
      });
    },
    cancelThread: (threadId, options) => thread0(client, threadId, "cancel", options),
    stopThread: (threadId, options) => thread0(client, threadId, "stop", options, "stop"),
    pauseThread: (threadId, options) => thread0(client, threadId, "pause", options),
    unpauseThread: (threadId, options) => thread0(client, threadId, "unpause", options),
    getThreadHistory: (threadId, options) =>
      client.call({ method: "GET", path: thread(threadId, "history"), query: paramsOf(options) }),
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
    getAuditLog: (tree) =>
      client.call({
        method: "GET",
        path: `/executions/${encoded(tree.rootExecutionId)}/audit`,
        query: { tenantId: tree.tenantId },
      }),
    getOutboundCalls: (tree) =>
      client.call({
        method: "GET",
        path: `/executions/${encoded(tree.rootExecutionId)}/outbound`,
        query: { tenantId: tree.tenantId },
      }),
    getPendingOutboundCalls: (query) =>
      client.call({ method: "GET", path: "/executions/pending-outbound", query: paramsOf(query) }),
    recordFeedback: (request) => {
      const { executionId, ...feedback } = request;
      return client.call({
        method: "POST",
        path: `/executions/${encoded(executionId)}/feedback`,
        body: bodyOf(feedback),
      });
    },
    checkHealth: (probe) => client.call({ method: "GET", path: "/health", query: { probe } }),
    close: () => Promise.resolve(),
  };
}

/** A change of a thread: its verb, the owner it names, what `--actor` expects. */
function thread0(
  client: RemoteClient,
  threadId: string,
  verb: string,
  options: Query & { readonly actor?: { readonly id: string } | undefined },
  command?: "stop",
): Promise<never> {
  const { actor, ...fields } = options;
  return client.call({
    method: "POST",
    path: `/threads/${encodeURIComponent(threadId)}/${verb}`,
    expectedActor: actor?.id,
    body: bodyOf(fields),
    ...(command === undefined ? {} : { command }),
  });
}
