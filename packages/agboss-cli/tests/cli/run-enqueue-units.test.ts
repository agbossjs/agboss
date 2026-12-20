/** #1614 AC5: `enqueueStart` hands the app exactly the options the call named, says what it queued and maps a refusal as `agboss run` does. */
import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "@agboss/core";
import type { ApplicationStart } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { assertEnqueueStarts, enqueueStart } from "../../src/cli/run-enqueue.js";

const START: ApplicationStart = { name: "echo-start", component: {} as never } as never;

function contextOf(values: OptionValues) {
  const said: string[] = [];
  const context = {
    command: "run",
    values,
    positionals: [],
    json: false,
    say: (line: string) => {
      said.push(line);
    },
    warn: () => undefined,
  } as never;
  return { context, said };
}

const queuedOf = {
  executionId: "e-1",
  threadId: "t-1",
  tenantId: "acme",
  status: "queued",
  deduplicated: false,
};

describe("#1614 AC5: enqueueStart", () => {
  it("AC5: names no option the call did not give, and says the queued line", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve(queuedOf));
    const { context, said } = contextOf({});

    const result = await enqueueStart(context, { enqueue } as never, START, "in", {});

    expect(enqueue.mock.calls).toStrictEqual([[START.component, "in", {}]]);
    expect(said).toEqual(["queued: execution e-1 on thread t-1 (queued)"]);
    expect(result).toEqual({ start: "echo-start", ...queuedOf });
  });

  it("AC5: hands over the thread, owner, tenant and execution values the call named", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve(queuedOf));
    const { context } = contextOf({ thread: "t-9" });
    const runCtx = { ownerId: "o-1", tenant: { tenantId: "acme" }, execution: { requestId: "r" } };

    await enqueueStart(context, { enqueue } as never, START, "in", runCtx);

    expect(enqueue.mock.calls[0]?.[2]).toStrictEqual({ threadId: "t-9", ...runCtx });
  });

  it("AC5: a refusal of the app is told as a run's: a tenant that is missing is a usage error", async () => {
    const refusal = new ValidationError.TenantRequired({
      operation: "enqueue",
      help: "h",
    });
    const enqueue = vi.fn((..._args: unknown[]) => Promise.reject(refusal));
    const { context } = contextOf({});

    await expect(
      enqueueStart(context, { enqueue } as never, START, "in", {}),
    ).rejects.toMatchObject({ code: "run.tenant-required" });
  });

  it("AC5: a refusal of the app that is a context's is a run's context error, not a decision's", async () => {
    const refusal = new ValidationError.DtoInvalid({
      message: "invalid SearchContext",
      dto: "SearchContext",
      issues: [],
    });
    const enqueue = vi.fn((..._args: unknown[]) => Promise.reject(refusal));
    const { context } = contextOf({});

    await expect(
      enqueueStart(context, { enqueue } as never, START, "in", {}),
    ).rejects.toMatchObject({ code: "run.context-invalid" });
  });

  it("AC5: --enqueue with --pause is refused, either alone is not", () => {
    const refused = () => {
      assertEnqueueStarts(contextOf({ enqueue: true, pause: "p" }).context);
    };

    expect(refused).toThrow(/--enqueue queues a new run.*see agboss help run$/);
    expect(() => {
      assertEnqueueStarts(contextOf({ enqueue: true }).context);
    }).not.toThrow();
    expect(() => {
      assertEnqueueStarts(contextOf({ pause: "p" }).context);
    }).not.toThrow();
  });
});
