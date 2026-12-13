/**
 * Every read of a run's checkpoint names the run's tenant (decision 61, #1471): a tenant-scoped saver (PostgreSQL's) looks
 * under "default" when the config names none, finds nothing for tenant acme's run and a paused run is recorded as finished
 * at no finish node. The saver below is that one: a thread belongs to the tenant that wrote it, and a read that names
 * another tenant — or none — finds nothing.
 */
import type { BaseCheckpointSaver } from "../../src/langchain-adapter/index.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { describe, expect, it } from "vitest";
import { OwnerToolApproval } from "../flow/fixtures/owner-approval.fixture.js";
import { Text } from "../../src/dto/index.js";
import { Tool } from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ScriptedChatModel } from "../fakes/scripted-model.js";
import { toolWorkflowOf } from "../fixtures/test-flow/star.workflow.js";
import { fakeDeps, memoryLedger, resumeWith, runText } from "../helpers.js";

class Email {
  @Text({ prompt: "the recipient" })
  to!: string;
}

class EmailSent {
  @Text()
  status!: string;
}

@Tool({
  name: "send-email-tool",
  description: "Send an email",
  effect: "read-only",
  approval: OwnerToolApproval,
  input: Email,
  output: EmailSent,
})
class SendEmail {
  execute({ to }: Email): Promise<EmailSent> {
    return Promise.resolve({ status: `sent to ${to}` });
  }
}

/** The reads of the saver that named a tenant other than the thread's own: each one a read that found nothing. */
const missed: string[] = [];

/** `saver` made tenant-scoped: a thread is its writing tenant's, and a read under another tenant finds nothing. */
function tenantScoped(saver: BaseCheckpointSaver): void {
  const owners = new Map<string, string>();
  const tenantOf = (config: { configurable?: Record<string, unknown> }): string => {
    const tenant = config.configurable?.tenant_id;
    return typeof tenant === "string" ? tenant : "default";
  };
  const threadOf = (config: { configurable?: Record<string, unknown> }): string =>
    String(config.configurable?.thread_id);
  const put = saver.put.bind(saver);
  const putWrites = saver.putWrites.bind(saver);
  const getTuple = saver.getTuple.bind(saver);
  saver.put = (config, ...rest) => {
    owners.set(threadOf(config), tenantOf(config));
    return put(config, ...rest);
  };
  saver.putWrites = (config, ...rest) => {
    owners.set(threadOf(config), tenantOf(config));
    return putWrites(config, ...rest);
  };
  saver.getTuple = (config) => {
    const owner = owners.get(threadOf(config));
    if (owner !== undefined && owner !== tenantOf(config)) {
      missed.push(`${threadOf(config)} of ${owner} read as ${tenantOf(config)}`);
      return Promise.resolve(undefined);
    }
    return getTuple(config);
  };
}

const callSend = [{ tool: "send-email-tool", args: { to: "boss@example.com" } }];

describe("a run of a tenant other than the default reads its checkpoints under its own tenant", () => {
  it("a run that waits for an approval is recorded as paused, and a resume finishes it", async () => {
    missed.length = 0;
    const alpha = new ScriptedChatModel([callSend, "Sent it."]);
    const deps = await fakeDeps(
      {},
      {
        workflow: toolWorkflowOf({ tools: [SendEmail] }),
        ledger: memoryLedger(),
        chatModel: (settings) =>
          settings.model === "test/alpha" ? alpha : new FakeListChatModel({ responses: [] }),
      },
    );
    if (deps.pause === undefined) throw new Error("the deps have no pause seam");
    tenantScoped(deps.pause.checkpointer);
    const contexts = { tenant: { tenantId: "acme", weight: 1 }, execution: {} };

    const paused = await runText("Email the boss", deps, { contexts });
    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(paused.tenantId).toBe("acme");

    const done = await resumeWith(paused, { approved: true }, deps);
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(missed).toStrictEqual([]);
  });
});
