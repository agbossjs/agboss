import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import http2 from "node:http2";
import { promisify } from "node:util";
import workerThreads from "node:worker_threads";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";
import { isInsideModelCall } from "../../models/calls/attempt-runner.js";
import { ShadowBoundary } from "./shadow-kinds.js";
import { currentShadowScope } from "./shadow-scope.js";

/**
 * The network block of a shadow replay (#1477): inside a replay's scope (and the build's) only an attempt of a
 * `@ModelProvider` call (`isInsideModelCall`) may reach outside the process — `fetch`, `node:http(s)` `request` / `get`,
 * `net.connect` / `createConnection`, a socket's own `connect`, `tls.connect`, `http2.connect`, a UDP socket (new, or
 * one made before: its `send` / `bind` / `connect`), a DNS query (the module's, a `Resolver`'s, callback and promise forms),
 * a child process (its `promisify`d form too) and a worker thread (it would run outside the replay's async context) are
 * refused before anything is sent, the replay's tripwire told first (`eval.network-blocked`, diverged-boundary). An agent's
 * connection and a library's own client (`undici`) go through `net` / `tls`, guarded here. This is defence in depth
 * for a stray call of code the replay does not freeze; what guarantees a declared boundary never runs live is the
 * cassette (`shadow-boundaries.ts`: fail closed on a miss). Code outside every scope — the CLI reading the live
 * history — is left as it is. Installed for the command's run only; nested runs share it.
 */

type AnyFunction = (...args: never[]) => unknown;

/** Whether a connection made now is refused; the error to throw for it (after the replay heard it). */
function refusalOf(via: string): Error | undefined {
  const scope = currentShadowScope();
  if (scope === undefined || isInsideModelCall()) return undefined;
  return scope.tripwire.trip({ boundary: ShadowBoundary.Network, name: via });
}

/** What a refused call does: a promise form rejects, anything else throws. */
function refuse(refused: Error, isAsync: boolean): Promise<never> {
  if (isAsync) return Promise.reject(refused);
  throw refused;
}

/**
 * The same function, checked before every call and every `new` (a worker); its own promise form
 * (`util.promisify.custom`, which `promisify(exec)` takes over the function) is guarded the same way. The proxy
 * stands over a fresh function, not the original: the original's promise form is a read-only property a proxy
 * of it would have to hand out as it is.
 */
function guarded<TFn extends AnyFunction>(original: TFn, via: string, isAsync: boolean): TFn {
  const stand = function shadowGuarded(): void {
    // never called: the proxy's traps call the original
  };
  const proxy: TFn = new Proxy(stand as unknown as TFn, {
    apply(_stand, thisArg: unknown, args: unknown[]): unknown {
      const refused = refusalOf(via);
      return refused === undefined
        ? Reflect.apply(original, thisArg, args)
        : refuse(refused, isAsync);
    },
    construct(_stand, args: unknown[], newTarget: AnyFunction): object {
      const refused = refusalOf(via);
      if (refused !== undefined) throw refused;
      return Reflect.construct(
        original,
        args,
        newTarget === proxy ? original : newTarget,
      ) as object;
    },
    get(_stand, key): unknown {
      const value: unknown = Reflect.get(original, key);
      return key === promisify.custom && typeof value === "function"
        ? guarded(value as AnyFunction, via, true)
        : value;
    },
  });
  return proxy;
}

/** One function that reaches outside the process: where it lives, its name, how a refusal reaches its caller. */
interface Exit {
  readonly owner: object;
  readonly method: string;
  readonly via: string;
  readonly isAsync: boolean;
}

const DNS_METHODS = [
  "lookup",
  "lookupService",
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTxt",
  "reverse",
] as const;

const PROCESS_METHODS = [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
] as const;

/** Every way out: HTTP, sockets, TLS, DNS (a query is a request too), UDP and a child process (it could make one). */
const EXITS: readonly Exit[] = [
  { owner: globalThis, method: "fetch", via: "fetch", isAsync: true },
  ...(["request", "get"] as const).flatMap((method) => [
    { owner: http, method, via: `http.${method}`, isAsync: false },
    { owner: https, method, via: `https.${method}`, isAsync: false },
  ]),
  { owner: net, method: "connect", via: "net.connect", isAsync: false },
  { owner: net, method: "createConnection", via: "net.createConnection", isAsync: false },
  { owner: net.Socket.prototype, method: "connect", via: "socket.connect", isAsync: false },
  { owner: tls, method: "connect", via: "tls.connect", isAsync: false },
  { owner: http2, method: "connect", via: "http2.connect", isAsync: false },
  { owner: dgram, method: "createSocket", via: "dgram.createSocket", isAsync: false },
  // a socket made before the block, or one a library holds, still sends, binds and connects through its prototype
  ...(["send", "bind", "connect"] as const).map((method) => ({
    owner: dgram.Socket.prototype,
    method,
    via: `dgram.${method}`,
    isAsync: false,
  })),
  // a worker runs outside the async context: nothing it does would answer to the replay
  { owner: workerThreads, method: "Worker", via: "worker_threads.Worker", isAsync: false },
  ...DNS_METHODS.flatMap((method) => [
    { owner: dns, method, via: `dns.${method}`, isAsync: false },
    { owner: dns.promises, method, via: `dns.promises.${method}`, isAsync: true },
  ]),
  // a resolver of its own: its methods are its prototype's, the module's functions never called
  ...DNS_METHODS.filter((method) => method.startsWith("resolve") || method === "reverse").flatMap(
    (method) => [
      { owner: dns.Resolver.prototype, method, via: `dns.Resolver.${method}`, isAsync: false },
      {
        owner: dns.promises.Resolver.prototype,
        method,
        via: `dns.promises.Resolver.${method}`,
        isAsync: true,
      },
    ],
  ),
  ...PROCESS_METHODS.map((method) => ({
    owner: childProcess,
    method,
    via: `child_process.${method}`,
    isAsync: false,
  })),
];

const put = (owner: object, method: string, value: unknown): void => {
  Object.defineProperty(owner, method, { value, configurable: true, writable: true });
};

/** Every way out replaced by its guard; how to put the originals back. */
function patch(): () => void {
  const originals = EXITS.map((exit) => ({
    exit,
    original: Reflect.get(exit.owner, exit.method) as AnyFunction,
  }));
  for (const { exit, original } of originals)
    put(exit.owner, exit.method, guarded(original, exit.via, exit.isAsync));
  syncBuiltinESMExports();
  return () => {
    for (const { exit, original } of originals) put(exit.owner, exit.method, original);
    syncBuiltinESMExports();
  };
}

/** The runs the block is installed for, and how to remove it. */
const installed: { runs: number; restore: (() => void) | undefined } = {
  runs: 0,
  restore: undefined,
};

/** Runs `work` with the block installed; it is removed when the last such run ends. */
export async function withShadowNetworkBlock<T>(work: () => Promise<T>): Promise<T> {
  installed.runs += 1;
  installed.restore ??= patch();
  try {
    return await work();
  } finally {
    installed.runs -= 1;
    const restore = installed.runs === 0 ? installed.restore : undefined;
    if (restore !== undefined) {
      installed.restore = undefined;
      restore();
    }
  }
}
