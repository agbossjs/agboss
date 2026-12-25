import type { ExperimentGateVerdict, ExperimentRecord } from "@agboss/core";
import type { OperatorSurface } from "./operator-surface.js";
import { encoded } from "./remote-calls.js";
import type { RemoteClient } from "./remote-client.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/** The online experiments (#1665, ADR-0048) on a remote control plane: `/control/v1/experiments/*`. */

type Experiments = OperatorSurface["experiments"];

const statusCheck = (experimentId: string) => ({
  command: "experiments status",
  options: [["id", experimentId]] as const,
});

const experimentPath = (experimentId: string, verb: string) =>
  `/experiments/${encoded(experimentId)}/${verb}`;

const postVerb = (
  client: RemoteClient,
  experimentId: string,
  verb: string,
  body: Readonly<Record<string, unknown>> = {},
): Promise<ExperimentRecord> =>
  client.call({
    method: "POST",
    path: experimentPath(experimentId, verb),
    check: statusCheck(experimentId),
    body,
  });

const readCalls = (client: RemoteClient): Pick<Experiments, "list" | "status" | "gate"> => ({
  list: (query) =>
    client.call({
      method: "GET",
      path: "/experiments",
      query: paramsOf({
        workflow: query.workflow,
        status: query.statuses,
        limit: query.limit,
        ...(query.tenantId === undefined ? { allTenants: true } : { tenantId: query.tenantId }),
      }),
    }),
  status: (experimentId) =>
    client.call({
      method: "GET",
      path: `/experiments/${encoded(experimentId)}`,
    }),
  gate: async (experimentId, variantId) => {
    const answer = await client.call<{ readonly verdict: ExperimentGateVerdict }>({
      method: "GET",
      path: experimentPath(experimentId, "gate"),
      query: { variant: variantId },
    });
    return answer.verdict;
  },
});

const changeCalls = (client: RemoteClient): Omit<Experiments, "list" | "status" | "gate"> => ({
  create: (input) =>
    client.call({
      method: "POST",
      path: "/experiments",
      check: {
        command: "experiments list",
        options:
          input.tenantScope === "*" ? [["all-tenants", true]] : [["tenant", input.tenantScope]],
      },
      body: bodyOf(input),
    }),
  reweight: (id, change) => postVerb(client, id, "reweight", bodyOf(change)),
  step: (id, variantId, fromBps) => postVerb(client, id, "step", bodyOf({ variantId, fromBps })),
  promote: (id, variantId) => postVerb(client, id, "promote", { variantId }),
  abort: (id) => postVerb(client, id, "abort"),
  abortVariant: (id, variantId) => postVerb(client, id, "abort", { variantId }),
  close: (id) => postVerb(client, id, "close"),
});

export const experimentCalls = (client: RemoteClient): Experiments => ({
  ...readCalls(client),
  ...changeCalls(client),
});
