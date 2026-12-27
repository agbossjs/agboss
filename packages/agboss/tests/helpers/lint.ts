/**
 * The repo's ESLint, run off the vitest fork's event loop (#1587). A typed lint's first file builds the TypeScript program
 * in one synchronous block — 5 s on a laptop, 72 s on a loaded CI runner (run 49301624009, `no-direct-time.test.ts`) — and
 * a fork whose loop is held 60 s with a report pending fails vitest's worker RPC (`onTaskUpdate`: a fixed 60 s, no option)
 * with every test green. So the lint runs on a worker thread of its own (`lint-worker.mjs`), one per test file: its later
 * lints reuse the program it built, as an in-process `ESLint` did, and the fork's loop stays free to answer vitest.
 * The worker is ended after the file's tests.
 */
import type { Linter } from "eslint";
import { Worker } from "node:worker_threads";
import { afterAll } from "vitest";

/** Where to lint from and how: ESLint's own `cwd` and `ignore`. */
export interface LintOptions {
  readonly cwd: string;
  readonly ignore?: boolean;
}

type LintRequest = LintOptions &
  ({ readonly code: string; readonly filePath: string } | { readonly file: string });

interface LintReply {
  readonly id: number;
  readonly messages?: Linter.LintMessage[];
  readonly error?: string;
}

interface Pending {
  readonly resolve: (messages: Linter.LintMessage[]) => void;
  readonly reject: (error: Error) => void;
}

const pending = new Map<number, Pending>();
let worker: Worker | undefined;
let nextId = 0;

function failAll(error: Error): void {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
  worker = undefined;
}

function started(): Worker {
  if (worker !== undefined) return worker;
  // the typed program of the whole repo does not fit a worker's default old space
  const thread = new Worker(new URL("./lint-worker.mjs", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 8192 },
  });
  thread.on("message", ({ id, messages, error }: LintReply) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error === undefined) request?.resolve(messages ?? []);
    else request?.reject(new Error(`ESLint failed on its worker thread:\n${error}`));
  });
  thread.on("error", failAll);
  thread.on("exit", (code) => {
    failAll(new Error(`the ESLint worker thread exited (${String(code)}) with a lint pending`));
  });
  worker = thread;
  return thread;
}

function lint(request: LintRequest): Promise<Linter.LintMessage[]> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    started().postMessage({ id, request });
  });
}

/** The messages of `code` linted as the file at `filePath` (ESLint's `lintText`). */
export const lintText = (
  code: string,
  filePath: string,
  options: LintOptions,
): Promise<Linter.LintMessage[]> => lint({ ...options, code, filePath });

/** The messages of the file `file` as it is on disk (ESLint's `lintFiles`). */
export const lintFile = (file: string, options: LintOptions): Promise<Linter.LintMessage[]> =>
  lint({ ...options, file });

afterAll(async () => {
  const thread = worker;
  worker = undefined;
  await thread?.terminate();
});
