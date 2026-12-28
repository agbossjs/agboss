import { createRequire, syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { tellPermissions } from "./seal-permissions.js";
import { closeSqlite } from "./seal-sqlite.js";
import { SealedError, type Refuse, type Surface } from "./sealed-error.js";

/**
 * Closes the ways out of the proofs' process (#1625): from `sealProcess` on, a socket, a name lookup, a listening port,
 * another process, a worker thread, code for the module loader's thread, a signal to another process or a `node:sqlite`
 * file is refused and told, whether the project's code reports the refusal or swallows it; what Node's own permission
 * model refuses is told as well (`seal-permissions.ts`). Built-ins are changed for good: only a process that exists for
 * the proofs calls it. It keeps ordinary code in; it is no sandbox for code that means to get out.
 */

const isObject = (value: unknown): value is Surface => typeof value === "object" && value !== null;

/** Where a `connect(…)` goes: `host:port`, or the path of a local socket. */
export function addressOf(args: readonly unknown[]): string {
  // `net.connect` hands its socket the arguments already read, as one list
  const [first, second]: readonly unknown[] = Array.isArray(args[0]) ? args[0] : args;
  if (isObject(first)) {
    if (typeof first.path === "string") return first.path;
    return `${typeof first.host === "string" ? first.host : "localhost"}:${String(first.port)}`;
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return first;
  return `${typeof second === "string" ? second : "localhost"}:${String(first)}`;
}

/** Replaces every function `names` lists that `surface` has: a call, or a `new`, throws the refusal. */
function close(
  surface: Surface,
  names: readonly string[],
  attemptOf: (name: string, args: readonly unknown[]) => string,
  refuse: Refuse,
): void {
  for (const name of names) {
    if (typeof surface[name] !== "function") continue;
    surface[name] = function closed(...args: readonly unknown[]): never {
      throw refuse(attemptOf(name, args));
    };
  }
}

const functionsOf = (surface: Surface): string[] =>
  Object.keys(surface).filter((name) => typeof surface[name] === "function");

/** A refused socket fails as one whose peer is away: its `error` event, so a client's own handling runs. */
function closeSockets(net: Surface, dgram: Surface, refuse: Refuse): void {
  const socket = (net.Socket as { readonly prototype: Socket }).prototype;
  socket.connect = function connect(this: Socket, ...args: unknown[]): Socket {
    this.destroy(refuse(`connect to ${addressOf(args)}`));
    return this;
  };
  const server = (net.Server as { readonly prototype: Surface }).prototype;
  close(server, ["listen"], () => "listen on a port", refuse);
  const datagram = (dgram.Socket as { readonly prototype: Surface }).prototype;
  close(datagram, ["bind", "connect", "send"], (name) => `UDP ${name}`, refuse);
}

/** The lookups of `node:dns`, callback and promise ones, and of every resolver made. */
function closeLookups(dns: Surface, refuse: Refuse): void {
  const asks = /^(?:lookup|lookupService|resolve\w*|reverse)$/u;
  const attempt = (_name: string, [host]: readonly unknown[]): string => `look up ${String(host)}`;
  const promises = dns.promises as Surface;
  for (const lookups of [dns, promises]) {
    const resolver = (lookups.Resolver as { readonly prototype: Surface }).prototype;
    const inherited = Object.getOwnPropertyNames(resolver).filter((name) => asks.test(name));
    const above = Object.getPrototypeOf(resolver) as Surface;
    const shared = Object.getOwnPropertyNames(above).filter((name) => asks.test(name));
    for (const [surface, names] of [
      [lookups, functionsOf(lookups).filter((name) => asks.test(name))],
      [resolver, inherited],
      [above, shared],
    ] as const)
      close(surface, names, attempt, refuse);
  }
}

/** The program a command starts: its arguments, and a variable set before it, may hold a secret. */
function programOf(command: unknown): string {
  // Stryker disable next-line StringLiteral: String.prototype.split with limit 1 always returns at least one element, so the default is unreachable
  const [first = ""] = String(command).trim().split(/\s/u, 1);
  // Stryker disable next-line StringLiteral: String.prototype.split always returns at least one element, so .at(-1) is never undefined
  const name = first.split(/[\\/]/u).at(-1) ?? "";
  return /^[\w.+-]+$/u.test(name) && !first.includes("=") ? name : "a command";
}

/** Other processes and threads: what runs there is not sealed. */
function closeProcesses(processes: Surface, threads: Surface, refuse: Refuse): void {
  close(
    processes,
    ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"],
    (name, [command]) => `${name} ${programOf(command)}`,
    refuse,
  );
  // what every one of them, `node:cluster` too, starts a process with
  const child = (processes.ChildProcess as { readonly prototype: Surface }).prototype;
  close(child, ["spawn"], () => "start a process", refuse);
  close(threads, ["Worker"], () => "start a worker thread", refuse);
}

/** What `sealProcess` changes: the built-ins of this process, or a test's stand-ins. */
export interface Builtins {
  readonly load: (name: string) => Surface;
  readonly process: Pick<NodeJS.Process, "pid" | "kill" | "dlopen">;
}

const own: Builtins = {
  load: createRequire(import.meta.url) as (name: string) => Surface,
  process,
};

/** Seals the process: every attempt from now on is refused, and given to `onAttempt`. */
export function sealProcess(
  onAttempt: (refusal: SealedError) => void,
  { load, process: self }: Builtins = own,
): void {
  const refuse: Refuse = (attempt) => {
    const refusal = new SealedError(attempt);
    onAttempt(refusal);
    return refusal;
  };
  closeSockets(load("node:net"), load("node:dgram"), refuse);
  closeLookups(load("node:dns"), refuse);
  closeProcesses(load("node:child_process"), load("node:worker_threads"), refuse);
  closeSqlite(load("node:sqlite"), refuse);
  // the hooks given to it run in the loader's thread, started before the seal; those of `registerHooks` run in this one
  close(
    load("node:module"),
    ["register"],
    () => "register code in the module loader's thread",
    refuse,
  );
  // written past the permission model, in the working directory
  close(load("node:trace_events"), ["createTracing"], () => "write a trace file", refuse);
  tellPermissions(load("node:fs"), self, onAttempt);
  close(load("node:inspector"), ["open"], () => "open the inspector", refuse);
  close(self, ["execve"], () => "replace the process", refuse);
  const kill = self.kill.bind(self);
  self.kill = (pid, signal) => {
    if (pid === self.pid) return kill(pid, signal);
    throw refuse(`signal the process ${String(pid)}`);
  };
  syncBuiltinESMExports();
}
