import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { Injectable } from "../../../src/components/decorators.js";
import { Logger, type LogEntry } from "../../../src/infrastructure/logger.js";
import type { Served } from "./listener-fixture.js";

/** What the listener's tests over a real application share: a server on a free port and a log that keeps its entries. */

export const kept: LogEntry[] = [];

@Injectable()
export class KeptLogger extends Logger {
  write(entry: LogEntry): void {
    kept.push(entry);
  }
}

/** The attributes of the `control.audit` entries, oldest first. */
export const auditsKept = (): readonly (LogEntry["attributes"] | undefined)[] =>
  kept.filter((entry) => entry.code === "control.audit").map((entry) => entry.attributes);

export async function listening(listener: RequestListener): Promise<Served> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}
