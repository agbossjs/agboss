/** Shared by the `--remote` tests (#1626): a real loopback control plane over an application that records its calls, and an empty directory. */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  controlPlaneHttpListener,
  secret,
  StaticBearerControlPlaneAuthenticator,
  type AnyTenantApp,
} from "@agboss/core";
import type { CliIo } from "../../src/cli/context.js";
import { agboss, envelope } from "../cli/agboss.js";

export const TOKENS = {
  VIEWER: "viewer-token-value-0123456789-0123456789-0123456789",
  OPERATOR: "operator-token-value-0123456789-0123456789-0123456789",
  ERASER: "eraser-token-value-0123456789-0123456789-0123456789",
  ADMIN: "admin-token-value-0123456789-0123456789-0123456789",
};

export interface RecordedCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

/** The answer of a method: a value, an error to reject with, or a function of the arguments. */
export type Outcome = unknown;

const METHODS = [
  "listHeld",
  "liftHold",
  "cancelHeld",
  "steer",
  "stop",
  "pause",
  "cancel",
  "eraseData",
  "erasureStatus",
  "cancelErasure",
  "exportLiveSnapshots",
  "activateBuild",
  "executionExpectations",
  "getStatusHistory",
  "listSchedules",
  "pauseSchedule",
  "resumeSchedule",
  "triggerScheduleNow",
];

/** What the application's container gives the listener: a clock that never fires, a log, a history. */
interface Infrastructure {
  /** `false`: the log takes no entry (an audit that is down). */
  isLogTaking: boolean;
  records: readonly object[];
}

/** The instance that answers. */
export const INSTANCE = { instanceId: "i-7", startedAt: new Date("2026-12-24T08:00:00.000Z") };

function fakeApp(
  calls: RecordedCall[],
  outcomes: Map<string, Outcome>,
  infrastructure: Infrastructure,
): AnyTenantApp {
  const answer = (method: string, args: readonly unknown[]): unknown => {
    calls.push({ method, args });
    const outcome = outcomes.get(method);
    return typeof outcome === "function"
      ? (outcome as (...given: readonly unknown[]) => unknown)(...args)
      : outcome;
  };
  const app: Record<string, unknown> = {
    resolve: () => ({
      ...INSTANCE,
      now: () => new Date(),
      monotonicNow: () => 0,
      sleep: () => new Promise<void>(() => undefined),
      write: () => undefined,
      taken: () => Promise.resolve(infrastructure.isLogTaking),
      query: () => Promise.resolve({ items: infrastructure.records }),
    }),
    watchExecution: (...args: readonly unknown[]) => answer("watchExecution", args),
  };
  for (const method of METHODS)
    app[method] = async (...args: readonly unknown[]) => {
      const outcome = await answer(method, args);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
  app.reflection = Object.fromEntries(
    ["summarize", "detectHotspots", "listAnomalies", "getSample", "scoreSample"].map((method) => [
      method,
      async (...args: readonly unknown[]) => {
        const outcome = await answer(method, args);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    ]),
  );
  return app as never;
}

/** A control plane and what was asked of its application. */
export class ControlPlane {
  readonly calls: RecordedCall[] = [];
  readonly outcomes = new Map<string, Outcome>();
  readonly infrastructure: Infrastructure = { isLogTaking: true, records: [] };
  /** The method and path of each request that arrived. */
  readonly asked: string[] = [];
  /** Answers in the control plane's place, when set. */
  answerWith: RequestListener | undefined;
  readonly #server: Server;
  readonly cwd = mkdtempSync(join(tmpdir(), "agboss-1626-rest-"));

  constructor() {
    const identity = (id: string, token: keyof typeof TOKENS, role: string) => ({
      token: secret(token),
      actor: { id },
      roles: [role as "viewer"],
      allowedTenants: "all" as const,
    });
    const listener = controlPlaneHttpListener(
      fakeApp(this.calls, this.outcomes, this.infrastructure),
      {
        authenticator: new StaticBearerControlPlaneAuthenticator({
          env: TOKENS,
          tokens: [
            identity("viewer-vera", "VIEWER", "viewer"),
            identity("sre-olga", "OPERATOR", "operator"),
            identity("dpo-emil", "ERASER", "eraser"),
            identity("sre-alice", "ADMIN", "admin"),
          ],
        }),
      },
    );
    this.#server = createServer((req, res) => {
      this.asked.push(`${String(req.method)} ${String(req.url)}`);
      (this.answerWith ?? listener)(req, res);
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return this;
  }

  get origin(): string {
    return `http://127.0.0.1:${String((this.#server.address() as AddressInfo).port)}`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
    rmSync(this.cwd, { recursive: true, force: true });
  }

  /** `agboss <argv> --remote <origin> --json` from the empty directory. */
  async run(
    argv: readonly string[],
    token: string = TOKENS.ADMIN,
    extra: Pick<CliIo, "fetch"> = {},
  ): Promise<{
    readonly exit: number;
    readonly stderr: string;
    readonly stdout: string;
    readonly body: Body;
  }> {
    const call = await agboss(
      [...argv, "--remote", this.origin, "--json"],
      this.cwd,
      { AGBOSS_REMOTE_TOKEN: token },
      false,
      extra,
    );
    return { exit: call.code, stderr: call.stderr, stdout: call.stdout, body: bodyOf(call) };
  }
}

export interface Body {
  readonly ok: boolean;
  readonly command: string;
  readonly result?: unknown;
  readonly created?: readonly string[];
  readonly warnings: readonly string[];
  readonly auditDegraded?: boolean;
  readonly error?: {
    readonly code: string;
    readonly exitCode: number;
    readonly message: string;
    readonly hint?: string;
    readonly nextCommand?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

/** The envelope: the whole of stdout, or its last object after a command's own lines (`executions watch`). */
function bodyOf(call: Awaited<ReturnType<typeof agboss>>): Body {
  const start = call.stdout.lastIndexOf('{\n  "schema": 1');
  return envelope({ ...call, stdout: call.stdout.slice(Math.max(start, 0)) }) as never;
}
