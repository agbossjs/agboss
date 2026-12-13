/**
 * #1401: the decisions and approvals channels are sealed with the rest of the checkpoint. An approver's
 * override (`decisions[callId].overrideInput`, the raw arguments they typed) is never plaintext in what the store
 * keeps, while the tool still runs with it after the resume.
 */
import { MemorySaver } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { SealingCheckpointSaver } from "../../../src/app/sealed-checkpointer.js";
import { callTools, decision, harness, replyWith, runLoop, startInput, write } from "./fixtures.js";

const MARKER = "bob@example.org";
const OVERRIDE = `to ${MARKER}, card 4111-1111-1111-1111`;

/** Everything the raw store holds, as text: checkpoints, metadata and pending writes. */
const rawOf = (raw: MemorySaver): string =>
  JSON.stringify([raw.storage, raw.writes], (_key, value: unknown) =>
    value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value,
  );

describe("#1401: an approver's override is sealed in the checkpoint", () => {
  it("the raw store holds ciphertext only; the tool runs the override", async () => {
    const raw = new MemorySaver();
    const h = harness(
      { moves: [callTools(write("w1", "a.ts", "fine")), replyWith("done")] },
      new SealingCheckpointSaver(raw, { key: "k" }),
    );
    await runLoop(h.graph, startInput(), "t");

    const end = await runLoop(
      h.graph,
      decision({ approved: true, overrideInput: { path: "a.ts", content: OVERRIDE } }),
      "t",
    );

    expect(end).toEqual({ kind: "answered", reply: "done" });
    expect(h.effects).toEqual([`write a.ts=${OVERRIDE}`]);
    const stored = rawOf(raw);
    expect(stored).toContain("$agboss-sealed");
    expect(stored).not.toContain(MARKER);
    expect(stored).not.toContain("4111-1111");
  });

  it("the same run on the bare saver does hold it (the test sees what it must not)", async () => {
    const raw = new MemorySaver();
    const h = harness({ moves: [callTools(write("w1", "a.ts", "fine")), replyWith("done")] }, raw);
    await runLoop(h.graph, startInput(), "t");
    await runLoop(
      h.graph,
      decision({ approved: true, overrideInput: { path: "a.ts", content: OVERRIDE } }),
      "t",
    );

    expect(rawOf(raw)).toContain(MARKER);
  });
});
