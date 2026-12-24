/**
 * #1626 (AC3): unmocked SSE integration test through `controlPlaneHttpListener` and real `writeExecutionSse`:
 * requests `view: "operator"` and disconnecting a client stops the watch without cancelling or stopping the execution.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeApp, serve, TOKENS, type Served } from "./listener-fixture.js";

let served: Served | undefined;
afterEach(async () => {
  await served?.stop();
  served = undefined;
});

describe("#1626: unmocked control-plane SSE stream", () => {
  it("streams with view: operator and ends the watch on client disconnect without cancelling or stopping", async () => {
    const fake = fakeApp();
    let seenView: unknown;
    let watchAborted = false;
    let firstSent = (): void => undefined;
    const sent = new Promise<void>((resolve) => {
      firstSent = resolve;
    });
    Object.assign(fake.app, {
      watchExecution: (
        _id: string,
        options: { readonly view?: string; readonly signal: AbortSignal },
      ) => {
        seenView = options.view;
        return (async function* () {
          yield {
            sequence: 1,
            executionId: "e1",
            at: "2026-01-01T00:00:00.000Z",
            event: { kind: "execution.started" },
          };
          firstSent();
          await new Promise<void>((resolve) => {
            options.signal.addEventListener("abort", () => {
              watchAborted = true;
              resolve();
            });
          });
        })();
      },
    });
    served = await serve(fake);

    const controller = new AbortController();
    try {
      const response = await fetch(
        `${served.origin}/control/v1/executions/e1/stream?tenantId=acme`,
        {
          headers: { authorization: `Bearer ${TOKENS.acme}` },
          signal: controller.signal,
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const reader = response.body?.getReader();
      let received = "";
      const decoder = new TextDecoder();
      while (!received.includes("event: execution.started")) {
        const chunk = await reader?.read();
        if (chunk === undefined || chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      expect(received).toContain("event: execution.started");
      expect(seenView).toBe("operator");

      await sent;
    } finally {
      controller.abort();
    }
    await vi.waitFor(() => {
      expect(watchAborted).toBe(true);
    });
    expect(fake.calls.filter((call) => call.method === "cancel" || call.method === "stop")).toEqual(
      [],
    );
  });
});
