/**
 * #1683 — what a replay's own world is made of besides its cassette: the transcriptions of a record and of its children,
 * the text mask of the lookup (the candidate workflows' observability masks, one after the other), the earlier turns'
 * stored files seeded for the replay's tenant at the build's time, and the thread's turns written under their executions.
 */
import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../../src/app/app-deps.js";
import type { BuiltApplication } from "../../../src/application/create-app.js";
import { FileRepository } from "../../../src/infrastructure/file.repository.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import type { ShadowProjection } from "../../../src/eval/shadow/shadow-cassette.js";
import { writePastTurns } from "../../../src/eval/shadow/shadow-history.js";
import { ShadowFileStubs } from "../../../src/eval/shadow/shadow-files.js";
import { preparedWorld, transcriptsOf } from "../../../src/eval/shadow/shadow-replay-world.js";
import { FilePayloadSource } from "../../../src/dto/standard/file.js";
import { asFixture } from "../../helpers/as-fixture.js";

vi.mock("../../../src/run/versions.js", () => ({ executionVersions: () => ({}) }));
vi.mock("../../../src/pii/final-output-mask.js", () => ({
  storedStartLine: (_deps: unknown, start: string) => Promise.resolve(`start ${start}`),
  storedOutputOf: (_deps: unknown, _finish: string, output: unknown) => output,
}));

describe("#1683: the transcriptions of a record tree", () => {
  it("are the record's own and every child's, the deeper and the later over the earlier", () => {
    const tree = {
      fileTranscripts: { a: "root-a", b: "root-b" },
      children: [
        {
          fileTranscripts: { b: "child-b" },
          children: [{ children: [], fileTranscripts: { c: "grand-c" } }],
        },
        { children: [] },
      ],
    };

    expect(transcriptsOf(tree)).toEqual({ a: "root-a", b: "child-b", c: "grand-c" });
  });
});

describe("#1683: the world a replay is prepared with", () => {
  const record = asFixture<ExecutionHistoryRecord>({ tenantId: "acme", threadId: "t-1" });
  const now = new Date("2026-01-02T03:04:05.000Z");

  it("masks a text by every workflow's observability mask in turn, by none where a workflow has none", async () => {
    const saved: unknown[] = [];
    const repository = { save: (file: unknown) => (saved.push(file), Promise.resolve()) };
    const deps = asFixture<AppDeps>({ container: { get: () => repository } });
    const maskWith = (suffix: string) => ({
      deps: { pii: { observability: { text: (t: string) => `${t}${suffix}` } } },
    });
    const built = asFixture<BuiltApplication>({
      workflows: [maskWith("-1"), { deps: {} }, maskWith("-2"), { deps: { pii: {} } }],
      infrastructure: { clock: { now: () => now } },
    });
    const projection: ShadowProjection = { fieldKey: "k" };
    const stubs = new ShadowFileStubs("acme");

    await preparedWorld(deps, built, { projection, stubs, past: [], execution: record });

    expect(projection.text?.("x")).toBe("x-1-2");
  });

  it("seeds the earlier turns' stored files for the replay's tenant, made at the build's time", async () => {
    const saved: Record<string, unknown>[] = [];
    const repository = {
      save: (file: Record<string, unknown>) => (saved.push(file), Promise.resolve()),
    };
    const requested: unknown[] = [];
    const deps = asFixture<AppDeps>({
      container: { get: (token: unknown) => (requested.push(token), repository) },
    });
    const built = asFixture<BuiltApplication>({
      workflows: [],
      infrastructure: { clock: { now: () => now } },
    });
    const stubs = new ShadowFileStubs("acme");
    stubs.storedOf(
      {
        mediaType: "application/pdf",
        filename: "p.pdf",
        sha256: "a".repeat(64),
        source: FilePayloadSource.Stored,
      },
      "exec-1",
    );

    await preparedWorld(deps, built, {
      projection: { fieldKey: "k" },
      stubs,
      past: [],
      execution: record,
    });

    expect(requested).toEqual([FileRepository]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      tenantId: "acme",
      ownerId: "exec-1",
      mediaType: "application/pdf",
      filename: "p.pdf",
      createdAt: now,
    });
  });
});

describe("#1683: the thread's earlier turns", () => {
  it("are written as the turns of the executions that made them", async () => {
    const appended: Record<string, unknown>[] = [];
    const deps = asFixture<AppDeps>({
      config: { name: "desk-workflow" },
      turns: {
        createThread: () => Promise.resolve(),
        append: (turn: Record<string, unknown>) => (appended.push(turn), Promise.resolve()),
      },
    });

    await writePastTurns(deps, { tenantId: "acme", threadId: "t-1" }, [
      { ownerId: "exec-1", start: "s", input: {}, finish: "f", output: {} },
      { ownerId: "exec-2", start: "s", input: {}, finish: "f", output: {} },
    ]);

    expect(appended.map((turn) => turn.runId)).toEqual(["exec-1", "exec-2"]);
  });
});
