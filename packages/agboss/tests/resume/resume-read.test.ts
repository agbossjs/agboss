import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import { readResumeSnapshots, snapshotFromJson } from "../../src/resume/resume-read.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  snapshotHashOf,
  type ResumeSnapshot,
} from "../../src/resume/resume-snapshot.js";

/** What `agboss describe --json` and `agboss snapshots export` write, read back by `agboss check --against` (#1465). */

const flow = { nodes: { start: { kind: "start" } }, edges: [] };
const snapshot = (application = "shop"): ResumeSnapshot =>
  asFixture<ResumeSnapshot>({
    snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
    application,
    workflows: { "order-workflow": flow },
  });

const described = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    result: {
      snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
      application: { name: "shop" },
      workflows: [
        { name: "order-workflow", resumeContracts: flow },
        { name: "no-contract" },
        { resumeContracts: flow },
        { name: 3, resumeContracts: flow },
        { name: "array-contract", resumeContracts: [] },
        "text",
      ],
      ...extra,
    },
  });

describe("snapshotFromJson", () => {
  it("a snapshot is returned as it is", () => {
    expect(snapshotFromJson(snapshot())).toEqual(snapshot());
  });

  it.each([
    ["text", "x"],
    ["null", null],
    ["a list", []],
    ["no workflows", { application: "a", snapshotFormatVersion: 1 }],
    ["workflows as a list", { application: "a", workflows: [], snapshotFormatVersion: 1 }],
    ["no application", { workflows: {}, snapshotFormatVersion: 1 }],
    ["application as a number", { application: 1, workflows: {}, snapshotFormatVersion: 1 }],
  ])("%s: not a resume snapshot (no application and workflows)", (_, value) => {
    expect(snapshotFromJson(value)).toBe("not a resume snapshot (no application and workflows)");
  });

  it("no format version, or one that is not a number", () => {
    const base = { application: "a", workflows: {} };

    expect(snapshotFromJson(base)).toBe("not a resume snapshot (no snapshotFormatVersion)");
    expect(snapshotFromJson({ ...base, snapshotFormatVersion: "1" })).toBe(
      "not a resume snapshot (no snapshotFormatVersion)",
    );
  });

  it("a newer format says so, naming both versions", () => {
    const newer = SNAPSHOT_FORMAT_VERSION + 1;

    expect(
      snapshotFromJson({ application: "a", workflows: {}, snapshotFormatVersion: newer }),
    ).toEqual({
      reason: `snapshot format ${String(newer)} is newer than this build reads (${String(SNAPSHOT_FORMAT_VERSION)}): check with a newer agboss`,
      isNewer: true,
    });
    expect(
      snapshotFromJson({
        application: "a",
        workflows: {},
        snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
      }),
    ).not.toHaveProperty("isNewer");
  });

  it.each([
    ["not a record", "x"],
    ["no nodes", { edges: [] }],
    ["nodes as a list", { nodes: [], edges: [] }],
    ["no edges", { nodes: {} }],
    ["edges as a record", { nodes: {}, edges: {} }],
  ])("a workflow with %s is refused", (_, bad) => {
    expect(
      snapshotFromJson({
        application: "a",
        snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
        workflows: { good: flow, bad },
      }),
    ).toBe("a workflow of the snapshot has no nodes and edges");
  });
});

describe("readResumeSnapshots", () => {
  it.each([
    ["text that is not JSON", "{"],
    ["a JSON list", "[]"],
    ["JSON text", '"x"'],
    ["null", "null"],
    ["no result", "{}"],
    ["a result that is a list", '{"result":[]}'],
    ["a result that is text", '{"result":"x"}'],
    ["a describe of 0.1.1 (no format version)", '{"result":{"application":{},"workflows":[]}}'],
    [
      "a describe with the application as text",
      `{"result":{"snapshotFormatVersion":1,"application":"x","workflows":[]}}`,
    ],
    [
      "a describe with workflows as a record",
      `{"result":{"snapshotFormatVersion":1,"application":{},"workflows":{}}}`,
    ],
  ])("%s carries no snapshot", (_, text) => {
    expect(readResumeSnapshots(text)).toEqual({ kind: "none" });
  });

  it("a describe file is one snapshot, with no counts, of the workflows that have a contract", () => {
    const read = readResumeSnapshots(described());

    expect(read).toEqual({
      kind: "snapshots",
      snapshots: [
        {
          snapshot: {
            snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
            application: "shop",
            workflows: { "order-workflow": flow },
          },
          snapshotHash: snapshotHashOf(snapshot()),
          resting: [],
        },
      ],
    });
  });

  it("a describe file of a newer format is invalid and says it is newer", () => {
    const text = described({ snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION + 1 });

    const read = readResumeSnapshots(text);

    expect(read).toMatchObject({ kind: "invalid", isNewer: true });
    expect(read).toHaveProperty("reason", expect.stringContaining("is newer than this build"));
  });

  it("a describe file whose workflow has no nodes is invalid, not newer", () => {
    const text = described({ workflows: [{ name: "w", resumeContracts: { nodes: {} } }] });

    expect(readResumeSnapshots(text)).toEqual({
      kind: "invalid",
      reason: "a workflow of the snapshot has no nodes and edges",
    });
  });

  it("an export file is every snapshot with its counts, entries that are not counts left out", () => {
    const other = { ...snapshot("other") } as ResumeSnapshot;
    const text = JSON.stringify({
      result: {
        snapshots: [
          {
            snapshot: snapshot(),
            resting: [
              { workflow: "order-workflow", node: "start", count: 4 },
              { workflow: "order-workflow", node: "start" },
              { workflow: "order-workflow", count: 1 },
              { node: "start", count: 1 },
              { workflow: "w", node: "n", count: "3" },
              "text",
              null,
            ],
          },
          { snapshot: other },
          { snapshot: other, resting: "none" },
        ],
      },
    });

    expect(readResumeSnapshots(text)).toEqual({
      kind: "snapshots",
      snapshots: [
        {
          snapshot: snapshot(),
          snapshotHash: snapshotHashOf(snapshot()),
          resting: [{ workflow: "order-workflow", node: "start", count: 4 }],
        },
        { snapshot: other, snapshotHash: snapshotHashOf(other), resting: [] },
        { snapshot: other, snapshotHash: snapshotHashOf(other), resting: [] },
      ],
    });
  });

  it("an export file with no snapshots is an empty reading", () => {
    expect(readResumeSnapshots('{"result":{"snapshots":[]}}')).toEqual({
      kind: "snapshots",
      snapshots: [],
    });
  });

  it("an export entry that holds no snapshot, or an unreadable one, is invalid", () => {
    expect(readResumeSnapshots('{"result":{"snapshots":["x"]}}')).toEqual({
      kind: "invalid",
      reason: "not a resume snapshot (no application and workflows)",
    });
    expect(readResumeSnapshots('{"result":{"snapshots":[{"snapshot":{"x":1}}]}}')).toMatchObject({
      kind: "invalid",
    });
    const newer = JSON.stringify({
      result: {
        snapshots: [
          { snapshot: { ...snapshot(), snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION + 1 } },
        ],
      },
    });
    expect(readResumeSnapshots(newer)).toMatchObject({ kind: "invalid", isNewer: true });
  });
});
