import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { vi } from "vitest";
import { secret } from "../../../src/environments/secret.js";
import { StaticBearerControlPlaneAuthenticator } from "../../../src/http/control-plane/bearer-auth.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import type { ControlPlaneHttpOptions } from "../../../src/http/control-plane/options.js";
import { ExecutionContext } from "../../../src/flow/context/execution-context.js";
import { TenantContext } from "../../../src/flow/context/tenant-context.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { LogPipeline } from "../../../src/logging/log-pipeline.js";
import { NO_OBSERVABILITY_MASK } from "../../../src/pii/observability-mask.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { ExperimentRepository } from "../../../src/infrastructure/experiment.repository.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import type { PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { Logger, type LogEntry } from "../../../src/infrastructure/logger.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { attachChannelSeam } from "../../../src/app/channel-seam.js";
import type { AnyTenantApp } from "../../../src/app/types.js";

/** An application that records what the control plane asked of it, and a server that serves the listener. */

export const TOKENS = {
  viewer: "viewer-token-value-0123456789-0123456789-0123456789",
  operator: "operator-token-value-0123456789-0123456789-0123456789",
  eraser: "eraser-token-value-0123456789-0123456789-0123456789",
  admin: "admin-token-value-0123456789-0123456789-0123456789",
  overrider: "overrider-token-value-0123456789-0123456789-0123456789",
  viewingOverrider: "viewing-overrider-token-value-0123456789-0123456789",
  acme: "acme-operator-token-value-0123456789-0123456789-0123456789",
  acmeEraser: "acme-eraser-token-value-0123456789-0123456789-0123456789",
} as const;

const ENV = {
  VIEWER: TOKENS.viewer,
  OPERATOR: TOKENS.operator,
  ERASER: TOKENS.eraser,
  ADMIN: TOKENS.admin,
  OVERRIDER: TOKENS.overrider,
  VIEWING_OVERRIDER: TOKENS.viewingOverrider,
  ACME: TOKENS.acme,
  ACME_ERASER: TOKENS.acmeEraser,
};

export const bearerAuthenticator = (): StaticBearerControlPlaneAuthenticator =>
  new StaticBearerControlPlaneAuthenticator({
    env: ENV,
    tokens: [
      {
        token: secret("VIEWER"),
        actor: { id: "viewer-vera" },
        roles: ["viewer"],
        allowedTenants: "all",
      },
      {
        token: secret("OPERATOR"),
        actor: { id: "sre-olga" },
        roles: ["operator"],
        allowedTenants: "all",
      },
      {
        token: secret("ERASER"),
        actor: { id: "dpo-eli" },
        roles: ["eraser"],
        allowedTenants: "all",
      },
      {
        token: secret("ADMIN"),
        actor: { id: "sre-alice", orgId: "ops" },
        roles: ["admin"],
        allowedTenants: "all",
      },
      {
        token: secret("OVERRIDER"),
        actor: { id: "sre-ova" },
        roles: ["operator"],
        grants: ["override-assignee"],
        allowedTenants: "all",
      },
      {
        token: secret("VIEWING_OVERRIDER"),
        actor: { id: "viewer-vik" },
        roles: ["viewer"],
        grants: ["override-assignee"],
        allowedTenants: "all",
      },
      {
        token: secret("ACME_ERASER"),
        actor: { id: "acme-eve" },
        roles: ["eraser"],
        allowedTenants: ["acme"],
      },
      {
        token: secret("ACME"),
        actor: { id: "acme-ann" },
        roles: ["operator"],
        allowedTenants: ["acme"],
      },
    ],
  });

/** The application's own log pipeline over `logger`, with nothing to mask. */
function pipelineOf(logger: Logger, clock: VirtualClock): LogPipeline {
  const pipeline = new LogPipeline();
  const application = { instanceId: "i-1" } as ApplicationContext;
  pipeline.bind({
    logger,
    clock,
    application,
    build: undefined,
    mask: NO_OBSERVABILITY_MASK,
    contexts: { application, tenantContext: TenantContext, executionContext: ExecutionContext },
    fieldKey: "k",
  });
  return pipeline;
}

export interface FakeApp {
  readonly app: AnyTenantApp;
  readonly calls: { method: string; args: unknown[] }[];
  readonly lines: LogEntry[];
  readonly clock: VirtualClock;
  readonly outcomes: Map<string, unknown>;
  /** Makes the log throw at every entry, or take them again. */
  readonly refuseLogs: (isDown: boolean) => void;
  /** Makes the log never say what became of an entry, as behind a PII detector that hangs. */
  readonly stallLogs: () => void;
  /** The entries that wait so. */
  readonly stalled: () => number;
}

/** The methods the read routes call: each records its arguments and answers `outcomes[method]` (an `Error` is thrown, a function is called). */
export function fakeApp(): FakeApp {
  const calls: FakeApp["calls"] = [];
  const lines: LogEntry[] = [];
  const outcomes = new Map<string, unknown>();
  const clock = new VirtualClock();
  let isDown = false;
  let isStalled = false;
  let stalled = 0;
  const logger = new (class extends Logger {
    write(entry: LogEntry): void {
      if (isDown) throw new Error("the log is down");
      lines.push(entry);
    }
  })();
  const pipeline = pipelineOf(logger, clock);
  const taken = pipeline.taken.bind(pipeline);
  pipeline.taken = (call) => {
    if (!isStalled) return taken(call);
    stalled += 1;
    return new Promise<never>(() => undefined);
  };
  const methods = [
    "listPauses",
    "getStatusHistory",
    "listHeld",
    "listExecutions",
    "executionExpectations",
    "pendingOutboundCallsOf",
    "getExecution",
    "auditLogOf",
    "outboundCallsOf",
    "exportLiveSnapshots",
    "checkReadiness",
    "checkLiveness",
    "resume",
    "reassignPause",
    "setPauseTimeout",
    "cancel",
    "stop",
    "pause",
    "unpause",
    "steer",
    "liftHold",
    "cancelHeld",
    "recordFeedback",
    "settleOutboundCall",
    "eraseData",
    "erasureStatus",
    "cancelErasure",
    "activateBuild",
    "listSchedules",
    "pauseSchedule",
    "resumeSchedule",
    "triggerScheduleNow",
  ];
  const reflectionReads = [
    "summarize",
    "detectHotspots",
    "listAnomalies",
    "getSample",
    "scoreSample",
  ];
  const experimentCalls = [
    "create",
    "list",
    "status",
    "reweight",
    "step",
    "promote",
    "abort",
    "abortVariant",
    "close",
    "gate",
  ];
  const application = { instanceId: "i-1", startedAt: new Date(clock.now().getTime() - 60_000) };
  const history = {
    query: (query: unknown) => {
      calls.push({ method: "history.query", args: [query] });
      const records = outcomes.get("history") ?? [];
      return Promise.resolve({ items: records });
    },
    findAllByTenantIdAndThreadId: (tenantId: string, threadId: string) => {
      calls.push({ method: "history.findAllByTenantIdAndThreadId", args: [tenantId, threadId] });
      const records = outcomes.get("threadHistory") ?? [];
      return records instanceof Error ? Promise.reject(records) : Promise.resolve(records);
    },
  };
  const experimentStore = {
    find: (experimentId: string) => {
      calls.push({ method: "experiments.find", args: [experimentId] });
      const outcome = outcomes.has("experiments.find")
        ? outcomes.get("experiments.find")
        : outcomes.has("status")
          ? (outcomes.get("status") as { readonly experiment?: unknown } | undefined)?.experiment
          : undefined;
      if (typeof outcome === "function") return outcome(experimentId) as Promise<unknown>;
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  const app: Record<string, unknown> = {
    resolve: (token: unknown) => {
      if (token === Logger) return logger;
      if (token === Clock) return clock;
      if (token === LogPipeline) return pipeline;
      if (token === ApplicationContext) return application;
      if (token === ExecutionHistoryRepository) return history;
      return token === ExperimentRepository ? experimentStore : undefined;
    },
  };
  const recorded = (method: string) =>
    vi.fn((...args: unknown[]) => {
      calls.push({ method, args });
      const outcome = outcomes.has(method) ? outcomes.get(method) : { method };
      if (typeof outcome === "function") return outcome(...args) as unknown;
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    });
  // the store's own read, past the masks: `outcomes` holds its page as `storedPauses`
  const storedPauses = (...args: unknown[]) => {
    calls.push({ method: "storedPauses", args });
    const pauses = outcomes.get("storedPauses") ?? [];
    return pauses instanceof Error
      ? Promise.reject(pauses)
      : Promise.resolve({ pauses: pauses as PauseRecord[] });
  };
  attachChannelSeam(app, () => ({
    pauses: {
      findPageByTenantId: storedPauses,
      findPageOfAllTenants: (...args) => storedPauses(undefined, ...args),
    },
    hasTenantContext: true,
    goneChannelOf: () => undefined,
  }));
  for (const method of methods) app[method] = recorded(method);
  app.reflection = Object.fromEntries(reflectionReads.map((name) => [name, recorded(name)]));
  app.experiments = Object.fromEntries(experimentCalls.map((name) => [name, recorded(name)]));
  return {
    app: app as never,
    calls,
    lines,
    clock,
    outcomes,
    refuseLogs: (value) => {
      isDown = value;
    },
    stallLogs: () => {
      isStalled = true;
    },
    stalled: () => stalled,
  };
}

export interface Served {
  readonly origin: string;
  readonly stop: () => Promise<void>;
}

export interface ServedWithConnections extends Served {
  readonly connections: () => Promise<number>;
}

export async function serve(
  fake: FakeApp,
  options: Partial<ControlPlaneHttpOptions> = {},
): Promise<ServedWithConnections> {
  const listener = controlPlaneHttpListener(fake.app, {
    authenticator: bearerAuthenticator(),
    ...options,
  });
  const server: Server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    connections: () =>
      new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => {
          if (error !== null) reject(error);
          else resolve(count);
        });
      }),
    stop: () =>
      new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      ),
  };
}

export interface Answer {
  readonly status: number;
  readonly body: { ok: boolean; data?: unknown; error?: { code: string; message: string } };
  readonly headers: Headers;
}

export async function get(
  served: Served,
  path: string,
  token: string | undefined,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${served.origin}${path}`, {
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
  });
  return {
    status: response.status,
    body: (await response.json()) as Answer["body"],
    headers: response.headers,
  };
}

export async function post(
  served: Served,
  path: string,
  token: string | undefined,
  body: unknown = {},
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${served.origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed =
    text.startsWith("{") && !text.includes("\n{")
      ? (JSON.parse(text) as Answer["body"])
      : { ok: true, data: text };
  return { status: response.status, body: parsed, headers: response.headers };
}
