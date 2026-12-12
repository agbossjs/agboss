/**
 * #1477 — the world a shadow replay must never touch: loopback servers that count what reaches them (the "model API",
 * a webhook, a raw TCP port), the production desk's SQLite file and its export of 100 kept executions.
 */
import { createServer as createHttpServer, type Server } from "node:http";
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from "node:net";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportRecords, runProduction, type ProductionThread } from "./production.js";

/** The production desk's environment: its SQLite file and its keys. */
export const productionEnv = (dir: string): NodeJS.ProcessEnv => ({
  AGBOSS_SQLITE_TEST_PATH: join(dir, "production.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "shadow-replay-test-idempotency-secret-0123456789",
  SHADOW_PII_SECRET: "shadow-replay-production-pii-secret-0123456789",
});

/** A loopback server and how many requests or connections reached it. */
export interface Counted {
  readonly url: string;
  readonly port: number;
  readonly hits: () => number;
  readonly close: () => Promise<void>;
}

const portOf = (server: Server | TcpServer): number => (server.address() as AddressInfo).port;

const closing = (server: Server | TcpServer) => (): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

export async function countingHttp(): Promise<Counted> {
  let hits = 0;
  const server = createHttpServer((_request, response) => {
    hits += 1;
    response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = portOf(server);
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    port,
    hits: () => hits,
    close: closing(server),
  };
}

export async function countingTcp(): Promise<Counted> {
  let hits = 0;
  const server = createTcpServer((socket) => {
    hits += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = portOf(server);
  return { url: `tcp://127.0.0.1:${String(port)}`, port, hits: () => hits, close: closing(server) };
}

export const times = (
  count: number,
  make: (index: number) => ProductionThread,
): ProductionThread[] => Array.from({ length: count }, (_none, index) => make(index));

export const one =
  (name: string, text: string) =>
  (index: number): ProductionThread => ({
    threadId: `t-${name}-${String(index)}`,
    turns: [`case:${text} order 7 from customer${String(index)}@example.com`],
  });

/**
 * The 100 kept executions of production: what each case does on the candidate (`shadow-model.ts`) — 59 the same, 1
 * hand-over, 4 two-turn threads, 5 of each other kind, a rogue webhook and a rogue socket.
 */
export const PRODUCTION: readonly ProductionThread[] = [
  ...times(59, one("normal", "normal")),
  ...times(1, one("handover", "handover")),
  ...times(4, (index) => ({
    threadId: `t-thread-${String(index)}`,
    turns: [`case:first order 9 from thread${String(index)}@example.com`, "case:followup again"],
  })),
  ...times(5, one("route", "route")),
  ...times(5, one("boundary", "boundary")),
  ...times(5, one("pause", "pause")),
  ...times(5, one("refund", "refund")),
  ...times(5, one("error", "error")),
  ...times(5, one("resolved", "resolved")),
  ...times(1, one("rogue", "rogue")),
  ...times(1, one("socket", "socket")),
];

/** The kinds the 100 replays fall into, by the cases above. */
export const EXPECTED_DIVERGENCE = {
  matched: 59 + 1 + 8,
  "route-changed": 5,
  "diverged-boundary": 5 + 1 + 1,
  "new-pause": 5,
  "missing-pause": 5,
  "new-error": 5,
  "resolved-error": 5,
};

/** Production run, its kept executions exported, then three records it cannot replay appended (compacted, running, cancelled). */
export async function productionExport(
  threads: readonly ProductionThread[] = PRODUCTION,
): Promise<{ readonly dir: string; readonly file: string }> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-shadow-replay-"));
  const env = productionEnv(dir);
  await runProduction(env, threads);
  const file = join(dir, "traces.jsonl");
  await exportRecords(env, file);
  const [line = "{}"] = readFileSync(file, "utf8").split("\n");
  const kept = JSON.parse(line) as Record<string, unknown>;
  const unreplayable = [
    { ...kept, executionId: "x-compacted", rootExecutionId: "x-compacted", payloadCompacted: true },
    { ...kept, executionId: "x-running", rootExecutionId: "x-running", status: "running" },
    { ...kept, executionId: "x-cancelled", rootExecutionId: "x-cancelled", status: "cancelled" },
  ];
  appendFileSync(file, unreplayable.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return { dir, file };
}
