/**
 * #1610 AC2: the `Logger` a component injects (#1301) is a view of the instance's own logger: its class,
 * fields and methods are the logger's, only `write` differs — masked at each write, or, with the instance's
 * pipeline, stamped, masked with the workflow's policies and written in the order of the calls.
 */
import { describe, expect, it } from "vitest";
import { Logger, LogLevel, type LogEntry } from "../../src/infrastructure/logger.js";
import { LogPipeline } from "../../src/logging/log-pipeline.js";
import { maskedLoggerOf, viewOfLogger } from "../../src/pii/masked-logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { ApplicationContext } from "../../src/flow/context/application-context.js";
import { ExecutionContext } from "../../src/flow/context/execution-context.js";
import { TenantContext } from "../../src/flow/context/tenant-context.js";

class Keeping extends Logger {
  readonly entries: LogEntry[] = [];
  readonly #secret = "private";
  write(entry: LogEntry): void {
    this.entries.push(entry);
  }
  describe(): string {
    return `${this.#secret}:${String(this.entries.length)}`;
  }
}

const entry: LogEntry = {
  level: LogLevel.Info,
  code: "x.y",
  message: "mail bob@example.com",
  time: new Date(0),
};

describe("AC2: the view of a logger", () => {
  it("AC2: is the logger's class, fields and methods; a method runs on the logger itself", () => {
    const logger = new Keeping();
    const view = viewOfLogger(logger, () => undefined) as Keeping;

    expect(view).toBeInstanceOf(Keeping);
    expect(view.entries).toBe(logger.entries);
    expect(view.describe()).toBe("private:0");
  });

  it("AC2: without a pipeline the message goes through the mask at each write", () => {
    const logger = new Keeping();
    let hide = "<one>";
    const view = maskedLoggerOf(logger, () => hide);

    view.write(entry);
    hide = "<two>";
    view.write(entry);

    expect(logger.entries.map((one) => one.message)).toEqual(["<one>", "<two>"]);
    expect(logger.entries[0]).toMatchObject({ code: "x.y", level: "info" });
  });

  it("AC2: with the pipeline the entry is stamped, masked and written to the logger it views", async () => {
    const logger = new Keeping();
    const pipeline = new LogPipeline();
    pipeline.bind({
      logger,
      clock: new VirtualClock(),
      application: { instanceId: "i-1" } as ApplicationContext,
      mask: {
        isSyncOnly: false,
        value: (value) =>
          Promise.resolve(
            JSON.parse(JSON.stringify(value).replaceAll("bob@example.com", "<email>")),
          ),
        text: (text) => text,
        traceData: (value) => Promise.resolve(value),
      },
      contexts: {
        application: { instanceId: "i-1" } as ApplicationContext,
        tenantContext: TenantContext,
        executionContext: ExecutionContext,
      },
      fieldKey: "k",
    });
    const view = maskedLoggerOf(logger, (text) => text, pipeline);

    view.write({ ...entry, tenantId: "acme", attributes: { to: "bob@example.com" } });
    await pipeline.settled();

    expect(logger.entries).toEqual([
      {
        level: "info",
        code: "x.y",
        message: "mail <email>",
        time: new Date(0),
        instanceId: "i-1",
        tenantId: "acme",
        attributes: { to: "<email>" },
      },
    ]);
  });
});
