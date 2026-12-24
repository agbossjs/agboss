import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { LiveCallBlockedError } from "./errors.js";
import { sealProcess } from "./process-seal.js";

/** One test's network rules: the hosts it may reach, where a blocked call is reported. */
export interface NetworkPolicy {
  readonly allowed: readonly string[];
  readonly onBlocked: (error: LiveCallBlockedError) => void;
  /**
   * A policy that opens hosts for every test (a loopback server a fixture started): consulted by a
   * call of any test, besides the test's own policy. Its `onBlocked` is never called.
   */
  readonly isShared?: boolean;
  /** Whether the test's own sockets, processes and worker threads are refused too (`testWith(App, { seal: true })`). */
  readonly isSealed?: boolean;
}

const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** `localhost` stands for every loopback address. */
const expand = (hosts: readonly string[]): string[] =>
  hosts.flatMap((host) => (LOOPBACK.includes(host) ? LOOPBACK : [host]));

/**
 * Every policy holding the guard, with how many holds it has: one runner's policy is held once per
 * call in flight, so a call that ends never lifts the guard under another call of that runner (#1606).
 */
const active = new Map<NetworkPolicy, number>();
/**
 * The policies of the running `testWith` tests: a test's body runs in Vitest's async context, not
 * in its own scope, so code outside every scope answers to the test running — when one is alone.
 */
const ambient = new Map<NetworkPolicy, number>();
/** The policy of the test whose code makes a call: concurrent tests never see each other's hosts. */
const scope = new AsyncLocalStorage<NetworkPolicy>();
let restore: (() => void) | undefined;

const sharedPolicies = (): NetworkPolicy[] => [...active.keys()].filter((p) => p.isShared);

/**
 * Whose call this is: its own scope's policy, else the one running test's; two tests at once leave
 * it unknown — and an unknown call is allowed nothing but the shared hosts (fail closed, #1606).
 */
function ownPolicy(): NetworkPolicy | undefined {
  const own = scope.getStore();
  if (own !== undefined || ambient.size !== 1) return own;
  return [...ambient.keys()][0];
}

/** Adds one hold of `policy` to `holds`; returns how to take it back — once. */
function holdIn(holds: Map<NetworkPolicy, number>, policy: NetworkPolicy): () => void {
  holds.set(policy, (holds.get(policy) ?? 0) + 1);
  let isReleased = false;
  return () => {
    if (isReleased) return;
    isReleased = true;
    const left = (holds.get(policy) ?? 1) - 1;
    if (left > 0) holds.set(policy, left);
    else holds.delete(policy);
  };
}

/** A host one of the allowed hosts covers. */
export const isHostAllowed = (allowed: readonly string[], host: string): boolean =>
  expand(allowed).includes(host);

/** A request to a host the calling test does not allow: the failure, reported to that test. */
function blocked(host: string, via: string): LiveCallBlockedError | undefined {
  const own = ownPolicy();
  // a call answers to its own test's policy (and the shared ones) alone; one whose test is unknown
  // (two tests at once, a timer a finished one left) has no allowance: only a shared policy opens
  // a host for it — never another test's hosts (#1606)
  const judges = own === undefined ? sharedPolicies() : [own, ...sharedPolicies()];
  if (judges.some((policy) => isHostAllowed(policy.allowed, host))) return undefined;
  const error = new LiveCallBlockedError({
    message: `${via} to ${host} — the network is blocked in tests; allow it with testWith(…, { allowNetwork: ["${host}"] })`,
  });
  (own === undefined ? [...active.keys()] : [own]).forEach((policy) => {
    policy.onBlocked(error);
  });
  return error;
}

/** The refusal of a way out a sealed test does not allow, reported to that test; a test that is not sealed is let go. */
function sealedOff(attempt: string, host?: string): LiveCallBlockedError | undefined {
  const own = ownPolicy();
  if (own !== undefined && own.isSealed !== true) return undefined;
  const judges = own === undefined ? sharedPolicies() : [own, ...sharedPolicies()];
  if (host !== undefined && judges.some((policy) => isHostAllowed(policy.allowed, host)))
    return undefined;
  const fix =
    host === undefined ? "" : `; allow it with testWith(…, { allowNetwork: ["${host}"] })`;
  const error = new LiveCallBlockedError({
    message: `${attempt} — refused, the test is sealed (seal: true)${fix}`,
  });
  // an attempt whose test is unknown is told to every sealed one
  const told = own === undefined ? [...active.keys()].filter((policy) => policy.isSealed) : [own];
  for (const policy of told) policy.onBlocked(error);
  return error;
}

/** The sealed tests that run, and how the process is opened again once the last of them ends. */
const sealed = new Map<NetworkPolicy, number>();
let unseal: (() => void) | undefined;

/** Seals the process for one test; returns how to end that. */
function sealFor(policy: NetworkPolicy): () => void {
  if (policy.isSealed !== true) return () => undefined;
  const release = holdIn(sealed, policy);
  unseal ??= sealProcess(sealedOff);
  return () => {
    release();
    if (sealed.size > 0) return;
    unseal?.();
    unseal = undefined;
  };
}

/** The host of `http.request(url | options, …)`. */
export function hostOf(target: unknown): string {
  if (typeof target === "string") return new URL(target).hostname;
  if (target instanceof URL) return target.hostname;
  if (typeof target === "object" && target !== null) {
    if ("hostname" in target && typeof target.hostname === "string") return target.hostname;
    if ("host" in target && typeof target.host === "string")
      return target.host.replace(/:\d+$/, "");
  }
  return "localhost";
}

/** The host of `fetch(url | Request, …)`. */
export const fetchHostOf = (input: unknown): string =>
  input instanceof Request ? new URL(input.url).hostname : hostOf(input);

/** The same function, checked before every call; a blocked fetch rejects instead of throwing. */
function guarded<TFn extends (...args: never[]) => unknown>(
  original: TFn,
  via: string,
  hostFrom: (arg: unknown) => string,
): TFn {
  return new Proxy(original, {
    apply(target, thisArg: unknown, args: unknown[]): unknown {
      const failure = blocked(hostFrom(args[0]), via);
      if (failure === undefined) return Reflect.apply(target, thisArg, args);
      if (via === "fetch") return Promise.reject(failure);
      throw failure;
    },
  });
}

/** Replaces fetch and node:http(s) `request` / `get`; returns how to put the originals back. */
function patch(): () => void {
  const originals = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
  };
  globalThis.fetch = guarded(originals.fetch, "fetch", fetchHostOf);
  http.request = guarded(originals.httpRequest, "http.request", hostOf);
  http.get = guarded(originals.httpGet, "http.get", hostOf);
  https.request = guarded(originals.httpsRequest, "https.request", hostOf);
  https.get = guarded(originals.httpsGet, "https.get", hostOf);
  syncBuiltinESMExports();
  return () => {
    globalThis.fetch = originals.fetch;
    http.request = originals.httpRequest;
    http.get = originals.httpGet;
    https.request = originals.httpsRequest;
    https.get = originals.httpsGet;
    syncBuiltinESMExports();
  };
}

/**
 * Blocks the network for one hold of `policy` (every host but `policy.allowed`); returns how to
 * release that hold — once, whatever calls it again. The guard stays on while any hold remains.
 */
export function blockNetwork(policy: NetworkPolicy): () => void {
  const release = holdIn(active, policy);
  restore ??= patch();
  return () => {
    release();
    if (active.size === 0) {
      restore?.();
      restore = undefined;
    }
  };
}

/**
 * Runs `work` with the network blocked for it alone (every host but `policy.allowed`): calls it
 * makes, and every async step it starts, answer to `policy` — a concurrent test's hosts are not
 * its own. The guard stays on until the last call holding it ends.
 */
export async function withBlockedNetwork<TResult>(
  policy: NetworkPolicy,
  work: () => Promise<TResult>,
): Promise<TResult> {
  // every call holds the guard for its own lifetime, nested in its own policy too
  const unblock = blockNetwork(policy);
  try {
    return await scope.run(policy, work);
  } finally {
    unblock();
  }
}

/**
 * Runs a `testWith` test with the network blocked: `work` answers to `policy` as
 * `withBlockedNetwork`'s does, and so does the test's body while no other test runs beside it.
 */
export async function withTestNetwork<TResult>(
  policy: NetworkPolicy,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const release = holdIn(ambient, policy);
  const open = sealFor(policy);
  try {
    return await withBlockedNetwork(policy, work);
  } finally {
    open();
    release();
  }
}

/** A test's policy: the hosts it allows, a blocked call reported to the test's `book`. */
export const testNetworkPolicy = (
  allowed: readonly string[] | undefined,
  book: { report(failure: Error): Error },
  isSealed = false,
): NetworkPolicy => ({
  allowed: allowed ?? [],
  isSealed,
  onBlocked: (error) => {
    book.report(error);
  },
});
