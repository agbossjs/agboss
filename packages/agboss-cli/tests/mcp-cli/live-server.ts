/** A real `agboss mcp-cli` process on a project of its own (#1625): what a client on the other end of its pipes sees. */
import { spawn, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { request, type Reply } from "./talk.js";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const roots: string[] = [];
const servers: ChildProcess[] = [];

/** Ends every server and removes every project of the file's tests. */
export function endServers(): void {
  for (const server of servers.splice(0)) server.kill();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** The list of the fixture: all but one of them reach a store or fail. */
const ALL_WORKFLOWS = "workflows: [PayWorkflow, LookWorkflow, BreakWorkflow]";

/** The sound application of the `prove` fixture in a folder of its own: `agboss check` finds nothing wrong with it. */
export function soundProject(): {
  readonly root: string;
  readonly file: string;
  readonly sound: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-live-")));
  roots.push(root);
  cpSync(at("../fixtures/cli/prove"), root, { recursive: true });
  mkdirSync(join(root, "node_modules/@agboss"), { recursive: true });
  symlinkSync(at("../../../agboss"), join(root, "node_modules/@agboss/core"));
  symlinkSync(at("../../../../node_modules/vitest"), join(root, "node_modules/vitest"));
  const file = join(root, "pay.application.ts");
  const whole = readFileSync(file, "utf8");
  if (!whole.includes(ALL_WORKFLOWS)) throw new Error("the prove fixture lists other workflows");
  const sound = whole
    .replace(ALL_WORKFLOWS, "workflows: [LookWorkflow]")
    .replace(/^.*process\.(?:stdout|env).*\n/gmu, "");
  writeFileSync(file, sound);
  return { root, file, sound };
}

export interface LiveServer {
  readonly process: ChildProcess;
  /** The answer to a request. */
  readonly ask: (id: number, method: string, params?: unknown) => Promise<Reply>;
  /** The envelope a tool answers with. */
  readonly call: (id: number, name: string, args?: object) => Promise<Record<string, unknown>>;
  readonly notify: (method: string, params: unknown) => void;
  /** The ids answered so far. */
  readonly answered: () => readonly unknown[];
}

export function serverOn(
  root: string,
  argv: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): LiveServer {
  const tsx = createRequire(import.meta.url).resolve("tsx");
  const server = spawn(
    process.execPath,
    ["--import", tsx, at("../../src/cli/main.ts"), "mcp-cli", "--cwd", root, ...argv],
    { stdio: ["pipe", "pipe", "ignore"], env },
  );
  servers.push(server);
  const answered: unknown[] = [];
  const waiting = new Map<unknown, (reply: Reply) => void>();
  createInterface({ input: server.stdout }).on("line", (line) => {
    const reply = JSON.parse(line) as Reply;
    answered.push(reply.id);
    waiting.get(reply.id)?.(reply);
  });
  const send = (message: unknown): void => {
    server.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const ask = (id: number, method: string, params?: unknown): Promise<Reply> =>
    new Promise((resolve) => {
      waiting.set(id, resolve);
      send(request(id, method, params));
    });
  return {
    process: server,
    ask,
    call: async (id, name, args = {}) =>
      (await ask(id, "tools/call", { name, arguments: args })).result?.structuredContent as Record<
        string,
        unknown
      >,
    notify: (method, params) => {
      send({ jsonrpc: "2.0", method, params });
    },
    answered: () => answered,
  };
}

/** The text of `file` in `root`, once a process has written it. */
export const written = (root: string, file: string): Promise<string> =>
  new Promise((resolve) => {
    const read = (): void => {
      const path = join(root, file);
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (text === "") return;
      watcher.close();
      resolve(text);
    };
    const watcher = watch(root, read);
    read();
  });

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves once no process has any of the ids. */
export const gone = async (pids: readonly number[]): Promise<void> => {
  while (pids.some(isAlive)) await new Promise((resolve) => setImmediate(resolve));
};
