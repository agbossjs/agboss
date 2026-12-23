import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { vi } from "vitest";
import { secret } from "../../../src/environments/secret.js";
import { StaticBearerControlPlaneAuthenticator } from "../../../src/http/control-plane/bearer-auth.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import type { ControlPlaneHttpOptions } from "../../../src/http/control-plane/options.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { Logger, type LogEntry } from "../../../src/infrastructure/logger.js";
import { VirtualClock } from "../../../src/testing/index.js";
import type { AnyTenantApp } from "../../../src/app/types.js";

/** An application that records what the control plane asked of it, and a server that serves the listener. */

export const TOKENS = {
  viewer: "viewer-token-value-0123456789-0123456789-0123456789",
  operator: "operator-token-value-0123456789-0123456789-0123456789",
  eraser: "eraser-token-value-0123456789-0123456789-0123456789",
  admin: "admin-token-value-0123456789-0123456789-0123456789",
  acme: "acme-operator-token-value-0123456789-0123456789-0123456789",
} as const;

const ENV = {
  VIEWER: TOKENS.viewer,
  OPERATOR: TOKENS.operator,
  ERASER: TOKENS.eraser,
  ADMIN: TOKENS.admin,
  ACME: TOKENS.acme,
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
        token: secret("ACME"),
        actor: { id: "acme-ann" },
        roles: ["operator"],
        allowedTenants: ["acme"],
      },
    ],
  });

export interface FakeApp {
  readonly app: AnyTenantApp;
  readonly calls: { method: string; args: unknown[] }[];
  readonly lines: LogEntry[];
  readonly clock: VirtualClock;
  readonly outcomes: Map<string, unknown>;
}

/** The methods the read routes call: each records its arguments and answers `outcomes[method]` (an `Error` is thrown). */
export function fakeApp(): FakeApp {
  const calls: FakeApp["calls"] = [];
  const lines: LogEntry[] = [];
  const outcomes = new Map<string, unknown>();
  const clock = new VirtualClock();
  const logger = new (class extends Logger {
    write(entry: LogEntry): void {
      lines.push(entry);
    }
  })();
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
  ];
  const app: Record<string, unknown> = {
    resolve: (token: unknown) => (token === Logger ? logger : token === Clock ? clock : undefined),
  };
  for (const method of methods)
    app[method] = vi.fn((...args: unknown[]) => {
      calls.push({ method, args });
      const outcome = outcomes.has(method) ? outcomes.get(method) : { method };
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    });
  return { app: app as never, calls, lines, clock, outcomes };
}

export interface Served {
  readonly origin: string;
  readonly stop: () => Promise<void>;
}

export async function serve(
  fake: FakeApp,
  options: Partial<ControlPlaneHttpOptions> = {},
): Promise<Served> {
  const listener = controlPlaneHttpListener(fake.app, {
    authenticator: bearerAuthenticator(),
    ...options,
  });
  const server: Server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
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
