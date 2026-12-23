/**
 * #1610 AC2: `StepLogger` — injected with no provider listed — stamps each entry with the step, lease and
 * trace read at the call, masks the message and every string of the attributes with the workflow chain's
 * policies (formats, a project's asynchronous detector, the execution's `sensitive` values, a file's bytes
 * never shown) and writes them in the order of the calls; a mask that throws never fails the step.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import { Injectable, Logger, StepLogger, ExecutionStatus } from "../../src/index.js";
import { LogLevel, type LogEntry } from "../../src/infrastructure/logger.js";
import { MASK_FAILED } from "../../src/logging/log-pipeline.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { loggerFailures } from "./warnings.helper.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  BOOM,
  BrokenPolicy,
  LogEmailPolicy,
  LogExecutionContext,
  LoggingStart,
  ParentStart,
  RejectingPolicy,
  SecretCodePolicy,
  loggingApplication,
  script,
} from "./logging.fixture.js";

beforeEach(() => {
  resetLogged();
  script.run = () => undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const FILE_BYTES = Buffer.from("top secret bytes bob@example.com").toString("base64");

/** The entries a test wrote with `code`s starting with `seq.`, in the order written. */
const sequence = (): LogEntry[] => logged.filter((entry) => entry.code.startsWith("seq."));

describe("AC2: StepLogger needs no provider and no effect statement", () => {
  it("AC2: injected with nothing listed, it logs inside a step and the application assembles", async () => {
    script.run = (log) => {
      log.info("seq.1", "hello");
    };
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [RecordingLogger] })),
      {},
      { clock: new VirtualClock() },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(sequence().map((entry) => entry.message)).toEqual(["hello"]);
  });
});

describe("AC2: the step's place, the masks and the order", () => {
  it("AC2: stamps child step/lease context and masks sync, async, FileDto and sensitive values in FIFO order", async () => {
    script.run = (log, logger) => {
      log.info("seq.1", "mail bob@example.com code SECRET-1 by zoe-7", {
        contact: "bob@example.com",
        nested: { codes: ["SECRET-2", "plain"], when: new Date(0), big: 5n },
        error: Object.assign(new Error("boom SECRET-3"), { code: "E_BOOM" }),
        file: { mediaType: "text/plain", filename: "a.txt", inline: FILE_BYTES, sizeBytes: 31 },
        author: "zoe-7",
        skipped: undefined,
      });
      log.warn("seq.2", "second SECRET-4");
      logger.write({
        level: LogLevel.Info,
        code: "seq.3",
        message: "through the injected Logger: SECRET-5 bob@example.com",
        time: new Date("2026-02-02T02:02:02.000Z"),
        attributes: { who: "zoe-7" },
      });
      log.error("seq.4", "last");
    };
    const clock = new VirtualClock();
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({
          providers: [RecordingLogger],
          piiPolicies: [LogEmailPolicy],
          childPolicies: [SecretCodePolicy],
          asChild: true,
          executionContext: LogExecutionContext,
        }),
      ),
      {},
      { clock },
    );
    const result = await execute(
      app,
      ParentStart,
      { text: "hi" },
      { execution: { author: "zoe-7" } },
    );
    await app.close();

    expect(result.status).toBe(ExecutionStatus.Finished);
    const entries = sequence();
    expect(entries.map((entry) => entry.code)).toEqual(["seq.1", "seq.2", "seq.3", "seq.4"]);
    // the child's step: its workflow and node, its parent and root, the lease of the tree
    const [first] = entries;
    expect(first).toMatchObject({
      workflow: "logging-workflow",
      nodeId: "logging-action",
      visitNumber: 1,
      rootExecutionId: result.executionId,
      tenantId: "default",
      level: "info",
    });
    expect(first?.executionId).not.toBe(result.executionId);
    expect(first?.parentExecutionId).toBe(result.executionId);
    expect(typeof first?.leaseToken).toBe("number");
    expect(first?.time.getTime()).toBe(clock.now().getTime());
    // every text is masked by the application's format, the child's detector and the sensitive value
    const text = JSON.stringify(entries);
    for (const secret of ["bob@example.com", "SECRET-", "zoe-7", FILE_BYTES])
      expect(text, secret).not.toContain(secret);
    expect(first?.message).toBe("mail <email> code <secret-code> by <author>");
    expect(first?.attributes).toMatchObject({
      contact: "<email>",
      nested: { codes: ["<secret-code>", "plain"], when: "1970-01-01T00:00:00.000Z", big: "5" },
      error: { name: "Error", message: "boom <secret-code>", code: "E_BOOM" },
      author: "<author>",
      file: { mediaType: "text/plain", filename: "a.txt", sizeBytes: 31 },
    });
    expect(first?.attributes).not.toHaveProperty("skipped");
    // the injected Logger's entry keeps its own time, and is masked and stamped the same way
    expect(entries[2]).toMatchObject({
      time: new Date("2026-02-02T02:02:02.000Z"),
      workflow: "logging-workflow",
      attributes: { who: "<author>" },
    });
    expect(entries[2]?.message).toBe("through the injected Logger: <secret-code> <email>");
  });

  it("AC2: an entry says the step it was logged in, however late its mask answers", async () => {
    const places: (string | undefined)[] = [];
    script.run = async (log) => {
      log.info("seq.1", "SECRET-1");
      // the step goes on and ends before the detector answers
      places.push("logged");
      await Promise.resolve();
    };
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({ providers: [RecordingLogger], childPolicies: [SecretCodePolicy] }),
      ),
      {},
      { clock: new VirtualClock() },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(places).toEqual(["logged"]);
    expect(sequence()[0]).toMatchObject({
      executionId: result.executionId,
      nodeId: "logging-action",
      message: "<secret-code>",
    });
  });

  it("AC2: with no project detector an entry is written at once, in the call", async () => {
    const counts: number[] = [];
    script.run = (log) => {
      log.info("seq.1", "bob@example.com");
      counts.push(sequence().length);
      log.info("seq.2", "again");
      counts.push(sequence().length);
    };
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({ providers: [RecordingLogger], piiPolicies: [LogEmailPolicy] }),
      ),
      {},
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(counts).toEqual([1, 2]);
    expect(sequence()[0]?.message).toBe("<email>");
  });
});

describe("AC2: a mask that fails", () => {
  it.each([
    ["a detector that throws", BrokenPolicy],
    ["a detector that rejects", RejectingPolicy],
  ])(
    "AC2: %s leaves <masked: the PII mask failed> and never fails the step",
    async (_name, policy) => {
      vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      script.run = (log) => {
        log.warn("seq.1", `secret text ${BOOM}`, { token: "raw-value" });
        log.warn("seq.2", `again ${BOOM}`);
      };
      const { app } = await buildApplication(
        await applicationOf(
          loggingApplication({ providers: [RecordingLogger], childPolicies: [policy] }),
        ),
        {},
        { clock: new VirtualClock() },
      );
      const result = await execute(app, LoggingStart, { text: "hi" });
      await app.close();

      expect(result.status).toBe(ExecutionStatus.Finished);
      const [first, second] = sequence();
      expect(first?.message).toBe(MASK_FAILED);
      expect(first?.attributes).toEqual({ maskedError: MASK_FAILED });
      expect(second?.message).toBe(MASK_FAILED);
      expect(JSON.stringify(logged)).not.toContain("raw-value");
    },
  );
});

describe("AC2: outside a step", () => {
  @Injectable({ deps: [StepLogger] })
  class Starter {
    constructor(private readonly log: StepLogger) {}
    onStart(): void {
      this.log.info("seq.start", "start by bob@example.com with SECRET-9", { note: "SECRET-8" });
    }
  }

  it("AC2: onStart is masked by the union of the application's and every workflow's policies", async () => {
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({
          providers: [RecordingLogger, Starter],
          piiPolicies: [LogEmailPolicy],
          childPolicies: [SecretCodePolicy],
        }),
      ),
      {},
      { clock: new VirtualClock(new Date(0)) },
    );
    await app.flushLogs();
    await app.close();

    const [entry] = sequence();
    expect(entry).toMatchObject({
      message: "start by <email> with <secret-code>",
      attributes: { note: "<secret-code>" },
      time: new Date(0),
    });
    expect(entry).not.toHaveProperty("executionId");
    expect(entry).not.toHaveProperty("workflow");
  });

  it("AC2: a call after its step's frame closed is stamped with no step", async () => {
    let kept: StepLogger | undefined;
    script.run = (log) => {
      kept = log;
    };
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [RecordingLogger] })),
      {},
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    kept?.info("seq.late", "after the step");
    await app.flushLogs();
    await app.close();

    const [late] = logged.filter((entry) => entry.code === "seq.late");
    expect(late?.message).toBe("after the step");
    expect(late).not.toHaveProperty("executionId");
    expect(late).not.toHaveProperty("leaseToken");
  });
});

describe("AC2: a sink that throws", () => {
  @Injectable()
  class ThrowingLogger extends Logger {
    write(): void {
      throw new Error("disk full");
    }
  }

  it("AC2: the process is told once and the step goes on", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    script.run = (log) => {
      log.info("seq.1", "one");
      log.info("seq.2", "two");
    };
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [ThrowingLogger] })),
      {},
      { clock: new VirtualClock() },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(loggerFailures(warn)).toBe(1);
  });
});
