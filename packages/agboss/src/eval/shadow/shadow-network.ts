import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";
import { isInsideModelCall } from "../../models/calls/attempt-runner.js";
import { ShadowBoundary } from "./shadow-kinds.js";
import { currentShadowScope } from "./shadow-scope.js";

/**
 * The network block of a shadow replay (#1477): inside a replay's scope (and the build's) only an attempt of a
 * `@ModelProvider` call (`isInsideModelCall`) may open a connection — `fetch`, `node:http(s)` `request` / `get`,
 * `net.connect` / `createConnection`, `tls.connect` and a socket's own `connect` are refused before anything is sent,
 * the replay's tripwire told first (`eval.network-blocked`, diverged-boundary). Code outside every scope — the CLI
 * reading the live history — is left as it is. Installed for the command's run only; nested runs share it.
 */

type AnyFunction = (...args: never[]) => unknown;

/** Whether a connection made now is refused; the error to throw for it (after the replay heard it). */
function refusalOf(via: string): Error | undefined {
  const scope = currentShadowScope();
  if (scope === undefined || isInsideModelCall()) return undefined;
  return scope.tripwire.trip({ boundary: ShadowBoundary.Network, name: via });
}

function guarded<TFn extends AnyFunction>(original: TFn, via: string, isAsync: boolean): TFn {
  return new Proxy(original, {
    apply(target, thisArg: unknown, args: unknown[]): unknown {
      const refused = refusalOf(via);
      if (refused === undefined) return Reflect.apply(target, thisArg, args);
      if (isAsync) return Promise.reject(refused);
      throw refused;
    },
  });
}

/** Every function that opens a connection, replaced; how to put the originals back. */
function patch(): () => void {
  const socket = net.Socket.prototype;
  const socketConnect = Object.getOwnPropertyDescriptor(socket, "connect")?.value as AnyFunction;
  const originals = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    netConnect: net.connect,
    netCreateConnection: net.createConnection,
    tlsConnect: tls.connect,
    socketConnect,
  };
  globalThis.fetch = guarded(originals.fetch, "fetch", true);
  http.request = guarded(originals.httpRequest, "http.request", false);
  http.get = guarded(originals.httpGet, "http.get", false);
  https.request = guarded(originals.httpsRequest, "https.request", false);
  https.get = guarded(originals.httpsGet, "https.get", false);
  net.connect = guarded(originals.netConnect, "net.connect", false);
  net.createConnection = guarded(originals.netCreateConnection, "net.createConnection", false);
  tls.connect = guarded(originals.tlsConnect, "tls.connect", false);
  Object.defineProperty(socket, "connect", {
    value: guarded(socketConnect, "socket.connect", false),
    configurable: true,
    writable: true,
  });
  syncBuiltinESMExports();
  return () => {
    globalThis.fetch = originals.fetch;
    http.request = originals.httpRequest;
    http.get = originals.httpGet;
    https.request = originals.httpsRequest;
    https.get = originals.httpsGet;
    net.connect = originals.netConnect;
    net.createConnection = originals.netCreateConnection;
    tls.connect = originals.tlsConnect;
    Object.defineProperty(socket, "connect", {
      value: socketConnect,
      configurable: true,
      writable: true,
    });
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
