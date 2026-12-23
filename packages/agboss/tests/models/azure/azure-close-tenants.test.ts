/**
 * Review 0.1.4 B2, H3: `close()` interrupts every running execution with one error object. The streamed call each of
 * two tenants had in flight is charged to its own tenant for what its own call had used.
 */
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../src/app/types.js";
import { BudgetScope } from "../../../src/budgets/budget.js";
import { ApplicationStoppingError } from "../../../src/errors.js";
import { CostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { seconds } from "../../../src/units/index.js";
import { ChatStart } from "../../channels/approval.workflow.js";
import { execute } from "../../helpers/flow.js";
import { appWithKeys } from "../gateway.js";
import { delta } from "./azure.fixture.js";
import { AzureApplication } from "./azure-app.workflow.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const ENV = {
  AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com",
  AZURE_DEPLOYMENT: "corp-gpt41",
};

/** An Azure whose answers stream some text — long for the tenant that says so — and then hang until they are aborted. */
const hanging = (
  url: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
): Promise<Response> => {
  if ((url instanceof Request ? url.url : url.toString()).startsWith("http://169.254.169.254/"))
    return Promise.resolve(Response.json({ access_token: "msi", expires_in: "3600" }));
  const text = (init?.body as string).includes("a long one") ? "x".repeat(4000) : "y".repeat(40);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta(text))}\n\n`));
      init?.signal?.addEventListener("abort", () => {
        controller.error(init.signal?.reason);
      });
    },
  });
  return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
};

it("close() interrupting two tenants' executions charges each its own call, and both fail with the stop itself", async () => {
  const running = await appWithKeys(AzureApplication, {
    processEnv: ENV,
    providerFetch: hanging,
  });
  app = running;
  const saved = vi.spyOn(running.resolve(CostLedgerRepository), "saveAll");
  const heard = new Set<string>();
  const run = (tenantId: string, text: string) =>
    execute(
      running,
      ChatStart,
      { text },
      {
        tenant: { tenantId },
        onStream: () => heard.add(tenantId),
      },
    ).catch((error: unknown) => error);
  const outcomes = Promise.all([run("tenant-a", "a long one"), run("tenant-b", "a short one")]);
  await vi.waitFor(() => {
    expect([...heard].sort()).toEqual(["tenant-a", "tenant-b"]);
  });

  await running.close({ timeout: seconds(1) });
  const [first, second] = await outcomes;

  expect(first).toBeInstanceOf(ApplicationStoppingError);
  expect(second).toBeInstanceOf(ApplicationStoppingError);
  // the ledger's write of each call: the tenant it is counted for, and the 4000 or 40 characters it had streamed
  const charged = saved.mock.calls.map(([counters, entries]) => [
    counters.find((counter) => counter.scope === BudgetScope.Tenant)?.key,
    entries.map((entry) => entry.outputTokens),
  ]);
  expect(charged.sort()).toEqual([
    ["tenant-a", [1000]],
    ["tenant-b", [10]],
  ]);
});
