import { describe, expect, it } from "vitest";
import { routeTo, fakeDeps, runText } from "./helpers.js";

describe("interrupted runs", () => {
  it("an aborted signal stops the run and stores an interrupted Turn", async () => {
    const deps = await fakeDeps({
      "test/router": [routeTo("alpha-agent")],
      "test/alpha": ["ok"],
    });
    const threadId = await deps.turns.createThread({
      workflow: "test-bundle-workflow",
      tenantId: "default",
    });
    const controller = new AbortController();
    controller.abort();

    await expect(runText("Hi", deps, { signal: controller.signal, threadId })).rejects.toThrow(
      "the run was cancelled",
    );

    expect(
      (await deps.turns.lastTurns("default", threadId, 10)).map((turn) => turn.status),
    ).toEqual(["cancelled"]);
  });
});
