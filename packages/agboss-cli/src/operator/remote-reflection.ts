import { randomUUID } from "node:crypto";
import type { ReflectionCalls, ReflectionWindow } from "./operator-surface.js";
import type { CommandPart } from "../cli/command-line.js";
import { encoded, foundOr404 } from "./remote-calls.js";
import type { RemoteClient } from "./remote-client.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/** The reads of the reflection rollups and `reflect score`, on a remote control plane (#1664). */

/** An instant of a request as the query has it. */
const instant = (ms: number | undefined): Date | undefined =>
  ms === undefined ? undefined : new Date(ms);

const windowQuery = ({ sinceMs, untilMs, ...slice }: ReflectionWindow) =>
  paramsOf({ ...slice, since: instant(sinceMs), until: instant(untilMs) });

export const reflectionCalls = (client: RemoteClient): ReflectionCalls => ({
  summarize: (request) =>
    client.call({ method: "GET", path: "/reflections/summary", query: windowQuery(request) }),
  detectHotspots: (request) =>
    client.call({ method: "GET", path: "/reflections/hotspots", query: windowQuery(request) }),
  listAnomalies: ({ bucketKind, sinceMs, ...asked }) =>
    client.call({
      method: "GET",
      path: "/reflections/anomalies",
      query: paramsOf({ ...asked, bucket: bucketKind, since: instant(sinceMs) }),
    }),
  getSample: ({ tenantId, executionId, showText }) =>
    foundOr404(client, {
      method: "GET",
      path: `/reflections/samples/${encoded(executionId)}`,
      query: paramsOf({ tenantId, ...(showText === true ? { showText: true } : {}) }),
    }),
  scoreSample: ({ sinceMs, idempotencyKey = randomUUID(), ...asked }) => {
    // the call may end before the scoring does: under its key the next one has no fresh limits
    const since = instant(sinceMs)?.toISOString();
    const options: readonly CommandPart[] = [
      ["workflow", asked.workflow],
      ["max-spend", asked.maxSpendUsd?.toString()],
      ["max-tokens", asked.maxTokens?.toString()],
      ["sample", asked.sampleRate?.toString()],
      ["since", since],
      ["idempotency-key", idempotencyKey],
    ];
    return client.call({
      method: "POST",
      path: "/reflections/score-sample",
      repeat: { command: "reflect score", options },
      body: bodyOf({ ...asked, idempotencyKey, since }),
    });
  },
});
