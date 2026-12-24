/** #996: every one of the 42 component kinds is classified by how it is tested atomically. */
import { describe, expect, it } from "vitest";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ATOMIC_TEST_OF, AtomicTest } from "../../src/testing/unit-kinds.js";

describe("#996: the atomic test of each component kind", () => {
  it("classifies exactly the kinds there are, none twice, none missing", () => {
    expect(Object.keys(ATOMIC_TEST_OF).sort()).toEqual(Object.values(ComponentKind).sort());
    expect(Object.values(ComponentKind)).toHaveLength(42);
  });

  it("names a runner of every kind that has behaviour; only declared data has none", () => {
    const declarative = Object.entries(ATOMIC_TEST_OF)
      .filter(([, test]) => test === AtomicTest.Declarative)
      .map(([kind]) => kind)
      .sort();

    expect(declarative).toEqual([
      "cluster-storage",
      "database-storage",
      "file-policy",
      "mesh",
      "object-storage",
    ]);
  });

  it("puts the kinds of #996's delta under testUnit, or testService for a multi-method one", () => {
    const unit = [
      ComponentKind.Channel,
      ComponentKind.ChannelSelector,
      ComponentKind.WorkingCalendar,
      ComponentKind.HttpAuthenticator,
      ComponentKind.ControlPlaneAuthenticator,
      ComponentKind.FileRedactor,
      ComponentKind.FileTranscriber,
      ComponentKind.RagReranker,
      ComponentKind.Budget,
      ComponentKind.HealthCheck,
      ComponentKind.Schedule,
      ComponentKind.ModelProvider,
    ];
    for (const kind of unit) expect(ATOMIC_TEST_OF[kind]).toBe(AtomicTest.Unit);
    for (const kind of [
      ComponentKind.Observer,
      ComponentKind.ChannelListener,
      ComponentKind.A2AAgent,
      ComponentKind.Injectable,
    ])
      expect(ATOMIC_TEST_OF[kind]).toBe(AtomicTest.Service);
  });
});
