import childProcess from "node:child_process";
import dgram from "node:dgram";
import nodeModule, { syncBuiltinESMExports } from "node:module";
import net, { type Socket } from "node:net";
import threads from "node:worker_threads";

/**
 * The ways out of a test besides `fetch` and `node:http(s)` (#1625, `testWith(App, { seal: true })`): a socket of the
 * code's own (a database driver's, a broker's), a datagram, another process, a worker thread and the module loader's
 * own thread, where nothing is guarded. Files and name lookups stay open. It keeps ordinary code in; it is no sandbox for code that means to get out.
 */

/** Whether an attempt to get out is refused, and with what: `host` is where it goes, when it names one. */
export type SealJudge = (attempt: string, host?: string) => Error | undefined;

type Callable = (this: unknown, ...args: unknown[]) => unknown;

/** Where a `connect(…)` goes: a host and port, or the path of a local socket. */
function addressOf(args: readonly unknown[]): { readonly text: string; readonly host?: string } {
  // `net.connect` hands its socket the arguments already read, as one list
  const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as readonly unknown[];
  const options = (
    typeof first === "object" && first !== null
      ? first
      : typeof first === "string" && Number.isNaN(Number(first))
        ? { path: first }
        : { port: first, host: second }
  ) as { readonly path?: unknown; readonly port?: unknown; readonly host?: unknown };
  if (typeof options.path === "string") return { text: options.path };
  const host = typeof options.host === "string" ? options.host : "localhost";
  return { text: `${host}:${String(options.port)}`, host };
}

/** Replaces `surface[name]`; returns how to put it back. */
function replaced(surface: object, name: string, by: (original: Callable) => unknown): () => void {
  const original = Reflect.get(surface, name) as Callable;
  Reflect.set(surface, name, by(original));
  return () => {
    Reflect.set(surface, name, original);
  };
}

/** The function, refused where `judge` says so. */
const refusing =
  (judge: SealJudge, attempt: string) =>
  (original: Callable): Callable =>
    function guarded(...args) {
      const refusal = judge(attempt);
      if (refusal !== undefined) throw refusal;
      return original.apply(this, args);
    };

/** A refused socket fails as one whose peer is away: its `error` event, so a client's own handling runs. */
const socketGuard =
  (judge: SealJudge) =>
  (original: Callable): Callable =>
    function connect(this: unknown, ...args) {
      const { text, host } = addressOf(args);
      const refusal = judge(`connect to ${text}`, host);
      return refusal === undefined ? original.apply(this, args) : (this as Socket).destroy(refusal);
    };

/** Puts `judge` before every way out; returns how to put the originals back. */
export function sealProcess(judge: SealJudge): () => void {
  const starts = refusing(judge, "start a process");
  const restore = [
    replaced(net.Socket.prototype, "connect", socketGuard(judge)),
    replaced(dgram.Socket.prototype, "connect", refusing(judge, "UDP connect")),
    replaced(dgram.Socket.prototype, "send", refusing(judge, "UDP send")),
    // what `spawn`, `exec`, `execFile`, `fork` and `node:cluster` start a process with
    replaced(childProcess.ChildProcess.prototype, "spawn", starts),
    replaced(
      nodeModule,
      "register",
      refusing(judge, "register code in the module loader's thread"),
    ),
    ...["spawnSync", "execSync", "execFileSync"].map((name) =>
      replaced(childProcess, name, starts),
    ),
    replaced(
      threads,
      "Worker",
      (Worker) =>
        new Proxy(Worker, {
          construct(target, args: unknown[], made): object {
            const refusal = judge("start a worker thread");
            if (refusal !== undefined) throw refusal;
            return Reflect.construct(target, args, made) as object;
          },
        }),
    ),
  ];
  syncBuiltinESMExports();
  return () => {
    for (const each of restore) each();
    syncBuiltinESMExports();
  };
}
