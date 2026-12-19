/**
 * #1620 AC1, AC2 — the effect guard's proxy in a dry run: a writing service's call is answered by its mock and the
 * service is never called; outside a dry run it is called as ever.
 */
import { describe, expect, it, vi } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { guarded, inComponent } from "../../src/app/effect-guard.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inStep } from "../helpers/in-step.js";

@McpServer({
  name: "notes",
  transport: McpTransport.Http,
  url: "https://n.example/mcp",
  tools: {},
  effect: "writes-external",
})
class NotesServer extends McpServerClient<Record<string, never>> {}

@A2AAgent({ name: "peer", url: "https://peer.example", costPerCall: usd(0.01) })
class PeerAgent extends A2AClient {}

const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));

describe("#1620 a mocked write through the guard's proxy", () => {
  it("AC2: an MCP write is the mock's answer in a dry run, the server's own outside one", async () => {
    const call = vi.fn(() => Promise.resolve("live"));
    const server = guarded(
      asFixture<{ call: (tool: string) => Promise<string> }>({ call }),
      NotesServer,
      {
        effect: "writes-external",
        label: undefined,
      },
    );
    const run = scope({ mocks: { mcp: { notes__put: "mocked" } } });

    const answered = await inDryRun(run, () =>
      inStep(() => inComponent("s", "at-least-once", () => server.call("put"))),
    );

    expect(answered).toBe("mocked");
    expect(call).not.toHaveBeenCalled();
    expect(await inStep(() => inComponent("s", "at-least-once", () => server.call("put")))).toBe(
      "live",
    );
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("AC2: an A2A write is the mock's answer, found by the operation", async () => {
    const execute = vi.fn(() => Promise.resolve("live"));
    const peer = guarded(
      asFixture<{ execute: (input: object) => Promise<string> }>({ execute }),
      PeerAgent,
      {
        effect: "writes-external",
        label: undefined,
      },
    );
    const run = scope({ mocks: { a2a: { "peer.execute": "mocked" } } });

    expect(
      await inDryRun(run, () =>
        inStep(() => inComponent("s", "at-least-once", () => peer.execute({}))),
      ),
    ).toBe("mocked");
    expect(execute).not.toHaveBeenCalled();
  });
});
