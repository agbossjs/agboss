/**
 * #996: `testUnit` runs the single-purpose components — a channel, a channel selector, a working
 * calendar, an HTTP authenticator, a code reranker, a budget, a health check, a model provider, a
 * file redactor and a file transcriber — on a container of their own, with per-call overrides.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  Budget,
  BudgetPeriod,
  BudgetScope,
  ChannelListener,
  ChannelSelector,
  ExecutionContext,
  HealthCheck,
  HealthCheckResult,
  HttpAuthResult,
  HttpAuthenticator,
  Injectable,
  Observer,
  WorkingCalendar,
  type WorkingCalendarContext,
  type WorkingCalendarHandler,
} from "../../../src/index.js";
import { A2AAgent } from "../../../src/a2a/a2a-decorator.js";
import { A2AClient } from "../../../src/a2a/client/a2a-client.js";
import { FileRedactor, type RedactionResult } from "../../../src/files/file-redactor.js";
import { FileTranscriber } from "../../../src/files/file-transcriber.js";
import { TestSetupError, testService, testUnit } from "../../../src/testing/index.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ATOMIC_TEST_OF, AtomicTest } from "../../../src/testing/unit-kinds.js";
import { usd } from "../../../src/units/index.js";
import {
  ApprovalDesk,
  ChatAppChannel,
  ChatAppToolApproval,
} from "../../channels/approval.workflow.js";

@Injectable()
class Directory {
  find(user: string): Promise<string> {
    return Promise.reject(new Error(`the real directory was asked for ${user}`));
  }
}

@HealthCheck({ name: "directory-health-check", deps: [Directory] })
class DirectoryHealthCheck {
  constructor(private readonly directory: Directory) {}

  async check(): Promise<HealthCheckResult> {
    return (await this.directory.find("probe")) === "up"
      ? HealthCheckResult.healthy()
      : HealthCheckResult.unhealthy("directory is down");
  }
}

@HttpAuthenticator({ name: "tenant-authenticator", deps: [ExecutionContext] })
class TenantAuthenticator {
  constructor(private readonly executionContext: ExecutionContext) {}

  authenticate() {
    return HttpAuthResult.authenticated({ ownerId: this.executionContext.tenant.tenantId });
  }
}

@Budget({ name: "desk-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
class DeskBudget {
  maxSpend() {
    return usd(5);
  }
}

@WorkingCalendar({ name: "plain-working-calendar" })
class PlainCalendar implements WorkingCalendarHandler {
  addWorkingTime(request: WorkingCalendarContext): Date {
    return new Date(request.from.getTime() + 3_600_000);
  }
}

@ChannelSelector({ name: "first-channel-selector", target: ChatAppToolApproval })
class FirstChannelSelector {
  selectChannel() {
    return ChatAppChannel;
  }
}

@Injectable()
class UpperRedactor extends FileRedactor {
  supports(mediaType: string): boolean {
    return mediaType === "text/plain";
  }

  redact(file: Parameters<FileRedactor["redact"]>[0]): Promise<RedactionResult> {
    return Promise.resolve({ file, found: [] });
  }
}

@Injectable()
class VerbatimTranscriber extends FileTranscriber {
  transcribe() {
    return Promise.resolve({ text: "verbatim" });
  }
}

describe("#996 AC1: single-purpose components run atomically", () => {
  it("a health check: its dependency replaced, its result an output", async () => {
    const check = testUnit(DirectoryHealthCheck);
    check.mockService(Directory).find.mockResolvedValue("down");

    const { output } = await check.run((self) => self.check());

    expect(output).toEqual(HealthCheckResult.unhealthy("directory is down"));
    expectTypeOf(check.service).toEqualTypeOf<DirectoryHealthCheck>();
  });

  it("a budget: the limit it reads, at no cost", async () => {
    const { output, spend } = await testUnit(DeskBudget).run((budget) => budget.maxSpend());

    expect(output).toBe(usd(5));
    expect(spend.totalUsd).toBe(0);
  });

  it("an authenticator reads the call's tenant, which a call overrides", async () => {
    const authenticate = testUnit(TenantAuthenticator);

    const first = await authenticate.run((self) => self.authenticate(), {
      tenant: { tenantId: "acme" },
    });
    const second = await authenticate.run((self) => self.authenticate(), {
      tenant: { tenantId: "globex" },
    });

    expect(first.output).toMatchObject({ caller: { ownerId: "acme" } });
    expect(second.output).toMatchObject({ caller: { ownerId: "globex" } });
  });

  it("a channel posts its ask for the call's tenant", async () => {
    const send = testUnit(ChatAppChannel);

    const { output } = await send.run(
      (channel) => channel.send({ pauseId: "p-1", input: {}, trail: [] } as never),
      { tenant: { tenantId: "acme" } },
    );

    expect(output).toBeDefined();
    expect(send.get(ApprovalDesk).tenants).toEqual(["acme"]);
  });

  it("a working calendar and a channel selector", async () => {
    const from = new Date("2026-12-01T09:00:00Z");
    const calendar = await testUnit(PlainCalendar).run((self) =>
      self.addWorkingTime({
        from,
        amount: { unit: "ms", amount: 1 },
        tenantId: "default",
      } as WorkingCalendarContext),
    );
    const selector = await testUnit(FirstChannelSelector).run((self) => self.selectChannel());

    expect(calendar.output).toEqual(new Date("2026-12-01T10:00:00Z"));
    expect(selector.output).toBe(ChatAppChannel);
  });

  it("a file redactor and a file transcriber, as services of the application", async () => {
    const redact = await testUnit(UpperRedactor).run((self) => self.supports("text/plain"));
    const text = await testUnit(VerbatimTranscriber).run((self) => self.transcribe());

    expect(redact.output).toBe(true);
    expect(text.output).toEqual({ text: "verbatim" });
  });

  it("a class none of them is refused, naming what to use", () => {
    class NotAComponent {
      noop(): void {
        return undefined;
      }
    }

    expect(() => testUnit(NotAComponent)).toThrow(TestSetupError);
    expect(() => testUnit(NotAComponent)).toThrow(/testService/);
  });
});

describe("#996 AC1: a call overrides its runner's tenant, execution values, owner and model", () => {
  it("per-call tenant and execution values reach the component's frame", async () => {
    const check = testUnit(TenantAuthenticator);

    const { output } = await check.run((self) => self.authenticate(), {
      tenant: { tenantId: "initech" },
      ownerId: "o-1",
    });

    expect(output).toMatchObject({ caller: { ownerId: "initech" } });
  });

  it("a call's model on a component that calls none is a setup error", async () => {
    const check = testUnit(DeskBudget);

    await expect(check.run((budget) => budget.maxSpend(), { model: [] })).rejects.toThrow(
      TestSetupError,
    );
  });
});

describe("#996 AC1: testService runs the observer, the listener and the A2A agent", () => {
  it("an observer's hook, a listener's hook and a custom A2A agent's headers", async () => {
    const events: string[] = [];

    @Observer({ name: "audit-observer" })
    class AuditObserver {
      onExecutionEnd(): void {
        events.push("end");
      }
    }

    @ChannelListener({ name: "audit-channel-listener" })
    class AuditListener {
      onPauseClosed(): void {
        events.push("closed");
      }
    }

    @A2AAgent({ name: "billing-a2a-agent", url: "http://billing.invalid" })
    class BillingAgent extends A2AClient {
      override getHeaders(): Record<string, string> {
        return { "x-tenant": "acme" };
      }
    }

    await testService(AuditObserver).run((observer) => {
      observer.onExecutionEnd();
    });
    await testService(AuditListener).run((listener) => {
      listener.onPauseClosed();
    });
    const headers = await testService(BillingAgent).run((agent) => agent.getHeaders());

    expect(events).toEqual(["end", "closed"]);
    expect(headers.output).toEqual({ "x-tenant": "acme" });
    expect(ATOMIC_TEST_OF[ComponentKind.A2AAgent]).toBe(AtomicTest.Service);
  });
});
