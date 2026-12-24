import { ConfigError } from "../core/error-families/config-errors.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { executionControlOf } from "../app/execution-control.js";
import { ExecutionRole } from "../app/execution-role.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { messageSkillsOf } from "./a2a-message-skill-rule.js";
import type { Class } from "../components/injection.js";
import { ComponentOptions } from "../components/component-options.js";
import { A2ATaskRepository } from "../infrastructure/a2a-task.repository.js";
import { Clock, IdGenerator, lazyLoad } from "../infrastructure/clock.js";
import { frameworkLogOf, Logger } from "../infrastructure/logger.js";
import { kilobytes, type Bytes } from "../units/index.js";
import { isIngressApp, type A2AApp } from "./a2a-caller.js";
import {
  listenerAuthenticatorOf,
  listenerOf,
  notifyHost,
  writeRejection,
  type ListenerAuthenticator,
} from "./a2a-caller-gate.js";
import { endpointOf } from "./a2a-exports.js";
import { meshSettingsOf } from "../mesh/mesh-settings.js";
import type { A2AHttpBinding } from "./server/a2a-jsonrpc-http.js";
import type { ServedSkill } from "./server/a2a-skills.js";
import type { A2ADirectParts } from "./server/a2a-server-parts.js";
import { startsOfEndpoint, type A2AEndpointMeta } from "./a2a-endpoint.decorator.js";
import { A2ADirectMessageRepository } from "../infrastructure/a2a-direct-message.repository.js";
import { streamDrainOf } from "../http/stream-drain.js";
import { interfaceUrlOf } from "./a2a-public-url.js";
import { cardSourceOf, knownOf } from "./a2a-card-source.js";
import { serverFilesOf } from "./files/a2a-server-files.js";

/** `a2aHttpListener(app, { endpoint, authenticator, publicUrl, base?, onError?, maxBodySize? })` (#387, #808, #1316, #1320). */
export interface A2AHttpListenerOptions {
  /**
   * What it serves (#398 PR 3): an `@A2AEndpoint` listed in `@Application({ endpoints })` — its
   * skills are the agent's.
   */
  readonly endpoint: Class;
  /**
   * Who calls (an `@HttpAuthenticator` listed in `@Application({ services })`): the listener takes
   * its instance from the application's container when it is created and asks it on every request.
   * Its `schemes` are the card's `securitySchemes`.
   * Required, unless `allowAnonymous` is set or only signed mesh peers call (`@Mesh({ inboundMode:
   * Strict })` with a peer that propagates its tenant): else the listener is not made (`ConfigError`,
   * `[http.authenticator-required-for-tenant-context]`). A caller it names no owner for (a tenant's
   * key) owns no task of its own: each of its new tasks is reached by its id alone, and listing is `403`.
   */
  readonly authenticator?: Class;
  /**
   * Serves callers no authenticator vouches for (default `false`): the one explicit opt-in, for an
   * application with no `tenantContext` of its own (with one, or beside an `authenticator`, the
   * listener is not made: `ConfigError`). An anonymous caller's each new task gets an owner of its
   * own; the task's unpredictable id is the right to read, continue and cancel it, and `ListTasks` is
   * `403`. Nothing is bound to the connection: callers behind one proxy connection stay apart.
   */
  readonly allowAnonymous?: boolean;
  /**
   * Told of an error the listener or the authenticator hit (an authenticator that threw, a request
   * that failed past its own answers) with the request: for the host's own logging; its text never
   * goes on the wire. An error `onError` throws is ignored.
   */
  readonly onError?: (error: unknown, req: IncomingMessage) => void;
  /**
   * Where callers reach the listener, an absolute URL without the `base` (`https://billing.example`):
   * the card's interface URL is `publicUrl` + `base`. A function is asked once, when the listener
   * first needs it — a server that listens on port 0 knows its port only then.
   */
  readonly publicUrl: string | (() => string);
  /** The listener's path (`"/a2a"` → `POST /a2a`, the card at `/a2a/.well-known/agent-card.json`); default none. */
  readonly base?: string;
  /**
   * The largest request body read: over it → `413`, nothing run. By default `kilobytes(1024)`, or
   * more when a skill takes files (#859): room for its `maxTotalFileSize` as base64 and 256 KB more.
   */
  readonly maxBodySize?: Bytes;
  /**
   * Whether the trace context (`traceparent`, `tracestate`) of a caller that is no verified `@Mesh`
   * peer is the remote parent of the task's trace (#1611). Default `false`: such a caller's trace is
   * only linked to (`external-caller`, its `tracestate` dropped) and the task starts a trace of its
   * own — a public endpoint's caller can neither join nor collide with another tenant's trace. Set it
   * behind a proxy or gateway that sanitizes the headers.
   */
  readonly trustIncomingTraceContext?: boolean;
}

const HTTP_UNAVAILABLE = 503;
const LISTENER_UNAVAILABLE = { code: "a2a.listener-failed", error: "the agent is not available" };

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/** The default `maxBodySize`: 1 MB. */
const MAX_BODY_SIZE = kilobytes(1024);

/**
 * The listener's `maxBodySize` (#859): as given, else 1 MB — or, when a skill takes more files, its
 * largest `maxTotalFileSize` as base64 (4 bytes for 3) and 256 KB for the rest of the message.
 */
export function maxBodySizeOf(
  given: Bytes | undefined,
  skills: readonly Pick<ServedSkill, "inputFiles" | "fileLimits">[],
): Bytes {
  if (given !== undefined) return given;
  const largest = Math.max(
    0,
    ...skills.flatMap((skill) =>
      skill.inputFiles.length === 0 ? [] : [skill.fileLimits.maxTotalFileSize],
    ),
  );
  return Math.max(MAX_BODY_SIZE, Math.ceil((largest * 4) / 3) + kilobytes(256)) as Bytes;
}

/**
 * An ingress instance (#1614, ADR-0045) runs no step: a skill that answers with a direct message
 * (`A2AReply.Message`, #860) needs the answer of a run made here, so it is refused when the listener is
 * created — only task skills are queued for a worker.
 */
function refusedOnIngress(app: A2AApp, endpoint: A2AEndpointMeta): void {
  if (!isIngressApp(app)) return;
  const direct = messageSkillsOf(endpoint);
  if (direct.length === 0) return;
  throw new ConfigError.Option({
    message: `[a2a.message-skill-on-ingress] ${endpoint.name} serves ${direct.map((start) => declarationOf(start)?.options.name ?? start.name).join(", ")} with A2AReply.Message, which an instance with role "${ExecutionRole.Ingress}" cannot answer: serve them from an api or all instance, or make them A2AReply.Task`,
  });
}

/** The server's modules, loaded with the first request (the root import stays lean). */
const serverModules = () =>
  Promise.all([
    lazyLoad(import("./server/a2a-skills.js")),
    lazyLoad(import("./server/a2a-card.js")),
    lazyLoad(import("./server/a2a-request-handler.js")),
    lazyLoad(import("./server/a2a-local-runs.js")),
  ]);

/** What an app `createApp` or `testWith` built has: its mesh settings and its trees' control. */
function builtAppOf(app: A2AApp) {
  const mesh = meshSettingsOf(app);
  const control = executionControlOf(app);
  if (mesh === undefined || control === undefined)
    throw new ConfigError.Component({
      message: "[a2a.app-required] a2aHttpListener serves an app createApp or testWith built",
    });
  return { mesh, control };
}

/** What the listener's direct-reply skills work with (#860): the replies and the default skill. */
const directPartsOf = (
  app: A2AApp,
  skills: readonly ServedSkill[],
  defaultSkill: Class | undefined,
): A2ADirectParts => ({
  messages: app.resolve(A2ADirectMessageRepository),
  defaultSkill: skills.find((skill) => skill.start === defaultSkill),
});

/** What the listener\'s skills are built from: the contracts, the workflows, the endpoint and the carrier of the components\' options. */
const skillSourcesOf = async (
  app: A2AApp,
  mesh: ReturnType<typeof builtAppOf>["mesh"],
  expose: A2AEndpointMeta,
) => ({
  contracts: await mesh.contracts(),
  workflows: mesh.workflows,
  expose,
  options: app.resolve(ComponentOptions),
});

/** Builds what the listener serves with, on its first request: the card, the handler, the stores. */
async function bindingOf(
  app: A2AApp,
  options: A2AHttpListenerOptions,
  checked: {
    readonly authenticator: ListenerAuthenticator | undefined;
    readonly endpoint: A2AEndpointMeta;
    /** The interface URL, when `publicUrl` is a text (checked at the listener's creation). */
    readonly url: string | undefined;
  },
): Promise<A2AHttpBinding> {
  const [{ servedSkillsOf }, { agentCardOf }, { A2AServerRequestHandler }, { LocalRuns }] =
    await serverModules();
  const { mesh, control } = builtAppOf(app);
  const expose = checked.endpoint;
  const known = knownOf(options, checked);
  const skills = servedSkillsOf(startsOfEndpoint(expose), await skillSourcesOf(app, mesh, expose));
  const clock = app.resolve(Clock);
  const card = agentCardOf({
    ...cardSourceOf(mesh, expose, known),
    expose,
    skills,
    madeAt: clock.now(),
  });
  const log = frameworkLogOf(app.resolve(Logger), clock);
  const parts = {
    app,
    endpoint: expose.name,
    tasks: app.resolve(A2ATaskRepository),
    control,
    clock,
    ids: app.resolve(IdGenerator),
    skills,
    runs: new LocalRuns(log),
    log,
    mesh,
    files: serverFilesOf(app, options),
    direct: directPartsOf(app, skills, expose.defaultSkill),
  };
  return {
    card,
    handler: new A2AServerRequestHandler(parts, card.card),
    ...listenerOf(options, known),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    mesh,
    log: parts.log,
    drain: streamDrainOf(app),
    base: options.base ?? "",
    trustIncomingTraceContext: options.trustIncomingTraceContext === true,
    maxBodySize: maxBodySizeOf(options.maxBodySize, skills),
  };
}

/**
 * Serves an application's `@A2AEndpoint` as an A2A v1.0 agent (#387, #808), for
 * `http.createServer(a2aHttpListener(app, { endpoint, authenticator, publicUrl, base }))`: its Agent
 * Card at `<base>/.well-known/agent-card.json` and the JSON-RPC binding at `POST <base>` —
 * `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`
 * (push methods `-32003`). Every request's caller is authenticated by the `authenticator` the
 * application's container created (not listed → this call throws), after its body is read and
 * parsed for its operation and task — nothing of it acted on before: a refused one is a real `401` /
 * `403` (a resolver that throws: `500`), and nothing runs. Each task is one root execution under the
 * task's id, kept in the application's `A2ATaskRepository`: a message resent with the same
 * `messageId` finds its task, a task outlives its connection — a caller that disconnects never
 * cancels it —, and `CancelTask` cancels that task alone.
 */
export function a2aHttpListener(
  app: A2AApp,
  options: A2AHttpListenerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const authenticator = listenerAuthenticatorOf(app, options.authenticator, options.allowAnonymous);
  const endpoint = endpointOf(app, options.endpoint);
  refusedOnIngress(app, endpoint);
  const base = options.base ?? "";
  // a text is checked now; a function when the first request needs it (a port known once it listens)
  const url =
    typeof options.publicUrl === "string" ? interfaceUrlOf(options.publicUrl, base) : undefined;
  const log = frameworkLogOf(app.resolve(Logger), app.resolve(Clock));
  let binding: Promise<A2AHttpBinding> | undefined;
  const http = () => lazyLoad(import("./server/a2a-jsonrpc-http.js"));
  const bound = (): Promise<A2AHttpBinding> => {
    binding ??= bindingOf(app, options, { authenticator, endpoint, url }).catch(
      (error: unknown) => {
        binding = undefined; // built again by the next request
        throw error;
      },
    );
    return binding;
  };
  return (req, res) => {
    const served = Promise.all([bound(), http()]).then(([ready, { serveA2AHttp }]) =>
      serveA2AHttp(ready, req, res),
    );
    served.catch((error: unknown) => {
      // a failure past the binding's own answers (its build, a broken socket): logged by its class
      // (a framework error by its own fixed text), never an error's text on the wire
      const what = error instanceof ConfigError.Component ? error.message : nameOf(error);
      log.error("a2a.listener-failed", `the A2A listener failed to serve a request: ${what}`);
      notifyHost(options.onError, error, req);
      if (res.headersSent) res.destroy();
      else writeRejection(res, HTTP_UNAVAILABLE, LISTENER_UNAVAILABLE);
    });
  };
}
