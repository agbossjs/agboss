/**
 * #1620 AC1 (fail closed) — every place a run can write or leave the process is on one list
 * (`DRY_RUN_SEAMS`): intercepted, refused or live. A seam added without a line there, or a line
 * nothing in the source uses, fails here; every refused seam stops a dry run with
 * `SimulationError.Refused` and calls nothing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DRY_RUN_SEAMS, liveSeam, type DryRunSeam } from "../../src/app/dry-run-registry.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { dryRunSent } from "../../src/app/dry-run-pause.js";
import { deleteScopeOf, indexOf } from "../../src/rag/rag-source.js";
import { refuseWritingPeer } from "../../src/app/dry-run-service.js";
import { sendOnce, sentBy } from "../../src/flow/runtime/pause-send.js";
import { mcpServer } from "../../src/tools/index.js";
import { z } from "zod";
import { inStep } from "../helpers/in-step.js";
import { PauseKind } from "../../src/infrastructure/pause-record.js";
import { asFixture } from "../helpers/as-fixture.js";

const SRC = join(import.meta.dirname, "../../src");

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourcesUnder(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** The kind of an entry as the source says it, also where a mutant wraps the literal. */
const kindOf = (kind: string): RegExp => new RegExp(`"${kind}"`);

const scope = (options = {}): DryRunScope =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));

describe("#1620 AC1 the seam registry", () => {
  const sources = sourcesUnder(SRC)
    .filter((file) => !file.endsWith("dry-run-registry.ts"))
    .map((file) => readFileSync(file, "utf8"));
  const used = new Set(
    sources.flatMap((text) =>
      [...text.matchAll(/(?:liveSeam|refuseSeam)\([^;]*?"([a-z][a-z.-]*)"\s*[,)]/g)].map(
        (match) => match[1] ?? "",
      ),
    ),
  );

  it("AC1: every seam a source hooks is on the list", () => {
    for (const seam of used) expect(Object.keys(DRY_RUN_SEAMS)).toContain(seam);
  });

  it("AC1: every refused seam has a hook in the source: none is added to the list and left open", () => {
    const refused = Object.entries(DRY_RUN_SEAMS)
      .filter(([, handling]) => handling === "refused")
      .map(([seam]) => seam);
    for (const seam of refused) expect(used, seam).toContain(seam);
  });

  it("AC1: every intercepted seam is named by the interception that answers it", () => {
    const text = sources.join("\n");
    const intercepted: Readonly<Record<string, RegExp>> = {
      tool: kindOf("tool"),
      action: kindOf("action"),
      "idempotency.run-once": kindOf("run-once"),
      "idempotency.send-once": kindOf("send-once"),
      "idempotency.fenced": kindOf("fenced"),
      "service.write": /simulatedService/,
      "channel.send": /dryRunSent/,
      "mcp.call": /synthesizedFromJsonSchema/,
      "a2a.call": /synthesizedPeer/,
      store: /routesDryRun/,
    };
    const listed = Object.entries(DRY_RUN_SEAMS)
      .filter(([, handling]) => handling === "intercepted")
      .map(([seam]) => seam);
    expect(listed.sort()).toEqual(Object.keys(intercepted).sort());
    for (const [seam, pattern] of Object.entries(intercepted)) expect(text, seam).toMatch(pattern);
  });

  it("AC1: outside a dry run a hook does nothing", () => {
    expect(() => {
      liveSeam("rag.write");
    }).not.toThrow();
  });

  for (const [seam, handling] of Object.entries(DRY_RUN_SEAMS)) {
    if (handling === "live") continue;
    it(`AC1: ${seam} (${handling}) stops a dry run that reaches it live with SimulationError.Refused`, () => {
      expect(() => {
        inDryRun(scope(), () => {
          liveSeam(seam as DryRunSeam);
        });
      }).toThrow(SimulationError.Refused);
    });
  }

  it("AC1: a RAG index write in a dry run is refused before the source is called", async () => {
    let indexed = 0;
    const source = {
      index: () => {
        indexed += 1;
        return Promise.resolve({});
      },
    };

    await expect(
      inDryRun(scope(), () => indexOf(source, asFixture<Parameters<typeof indexOf>[1]>({}))),
    ).rejects.toMatchObject({ seam: "rag.write" });
    expect(indexed).toBe(0);
  });

  it("AC1: deleting a scope's passages in a dry run is refused naming the seam, before the source is called", async () => {
    const deleteScope = vi.fn(() => 3);

    await expect(
      inDryRun(scope(), () =>
        deleteScopeOf({ deleteScope }, asFixture<Parameters<typeof deleteScopeOf>[1]>({})),
      ),
    ).rejects.toMatchObject({ seam: "rag.write" });
    expect(deleteScope).not.toHaveBeenCalled();
    expect(
      await deleteScopeOf({ deleteScope }, asFixture<Parameters<typeof deleteScopeOf>[1]>({})),
    ).toBe(3);
  });
});

describe("#1620 AC3 a pause in a dry run asks no channel", () => {
  const approval = asFixture<Parameters<typeof dryRunSent>[2]>({
    target: "refund-approval",
    kind: PauseKind.Approval,
  });
  const channel = { name: "slack" };

  it("AC3: pause-ephemeral lists the pause and waits", () => {
    const run = scope();

    expect(inDryRun(run, () => dryRunSent(run, channel, approval))).toEqual({});
  });

  it("AC3: auto-approve answers a tool approval approved", () => {
    const run = scope({ pausePolicy: "auto-approve" });

    expect(inDryRun(run, () => dryRunSent(run, channel, approval))).toEqual({
      decision: { approved: true },
    });
  });

  it("AC3: scripted answers take the pause of their target", () => {
    const run = scope({ pausePolicy: { answers: { "refund-approval": { approved: false } } } });

    expect(inDryRun(run, () => dryRunSent(run, channel, approval))).toEqual({
      decision: { approved: false },
    });
  });
});

describe("#1620 AC1 no live call reaches a fake of the outside", () => {
  it("AC1: an MCP facade tool with no mock is refused and its server is never called; a mock answers", async () => {
    const server = mcpServer("srv");
    const facade = server.tool({
      tool: "charge",
      description: "Charges",
      input: z.object({ id: z.string() }),
      output: z.object({ ok: z.boolean() }),
    });
    const called = vi.fn(() => Promise.resolve({ content: [], structuredContent: { ok: true } }));
    server.bind(called);

    await expect(inDryRun(scope(), () => facade.invoke({ id: "1" }))).rejects.toBeInstanceOf(
      SimulationError.Refused,
    );
    const answered = await inDryRun(scope({ mocks: { mcp: { srv__charge: { ok: false } } } }), () =>
      inStep(() => facade.invoke({ id: "1" })),
    );

    expect(answered).toMatchObject({ kind: "ok", value: { ok: false } });
    expect(called).not.toHaveBeenCalled();
  });

  it("AC1: a channel's send is never called: the pause's policy answers", async () => {
    const send = vi.fn();
    const channel = asFixture<Parameters<typeof sendOnce>[0]>({
      name: "slack",
      sender: { send },
    });
    const pause = asFixture<Parameters<typeof sendOnce>[1]>({
      target: "refund-approval",
      kind: PauseKind.Approval,
    });
    const run = scope({ pausePolicy: "auto-approve" });

    const sent = await inDryRun(run, () => sendOnce(channel, pause, undefined));

    expect(sent).toEqual({ decision: { approved: true } });
    expect(send).not.toHaveBeenCalled();
  });

  it("AC1: a call that reaches a writing A2A peer's wire is refused; a reading one goes on", () => {
    class Peer {
      readonly label = "peer";
    }

    expect(() => {
      inDryRun(scope(), () => {
        refuseWritingPeer(new Peer());
      });
    }).toThrow(SimulationError.Refused);
    expect(() => {
      refuseWritingPeer(new Peer());
    }).not.toThrow();
  });

  it("AC1: a send that reaches the channel itself is refused naming the seam, and the channel is never called", async () => {
    const send = vi.fn();

    await expect(
      inDryRun(scope(), () =>
        sentBy(
          asFixture({ name: "slack", sender: { send } }),
          asFixture<Parameters<typeof sentBy>[1]>({}),
          undefined,
        ),
      ),
    ).rejects.toMatchObject({ seam: "channel.send" });
    expect(send).not.toHaveBeenCalled();
  });
});
