/**
 * #1611 AC2: the pass that recovers a tree after a takeover starts a trace of its own and links to the
 * span the lost pass got to (`lease-takeover`), saying why, with which token and from which.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { resetLogged } from "../helpers/log.js";
import { AuditLogApplication, resetAuditLog } from "./fixtures/audit-log.application.js";
import { resetScopes } from "./fixtures/fence-children.workflow.js";
import { traceparentOfHead, type HeadCheckpoint } from "../../src/app/head-checkpoint.js";
import { levers, resetFence } from "./fixtures/fence.workflow.js";
import { rejectionOf, settle, takenOver } from "./fixtures/fence-takeover.js";

const exporter = new InMemorySpanExporter();
const two = testWith(AuditLogApplication, {
  instances: 2,
  tracerProvider: new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  }),
});

beforeEach(() => {
  exporter.reset();
  resetFence();
  resetRecovery();
  resetScopes();
  resetAuditLog();
  resetLogged();
});

afterEach(() => {
  levers.letGo?.();
});

describe("#1611 AC2: a takeover's recovery links to the span the lost pass got to", () => {
  two(
    "the recovered pass's root span carries a lease-takeover link with the reason and both tokens",
    async ({ apps, clock, leases }) => {
      const { call } = await takenOver(apps, clock, leases);

      const links = exporter
        .getFinishedSpans()
        .flatMap((span) => span.links)
        .filter((link) => link.attributes?.["agboss.link.kind"] === "lease-takeover");
      expect(links).toHaveLength(1);
      expect(links[0]?.attributes).toStrictEqual({
        "agboss.link.kind": "lease-takeover",
        "agboss.lease.reason": "recovered",
        "agboss.lease.token": 2,
        "agboss.lease.previous_token": 1,
      });
      const lostPass = exporter
        .getFinishedSpans()
        .map((span) => span.spanContext())
        .filter((context) => context.traceId === links[0]?.context.traceId);
      expect(lostPass.map((context) => context.spanId)).toContain(links[0]?.context.spanId);
      leases.thaw(apps[0] as never);
      levers.letGo?.();
      await settle();
      await rejectionOf(call);
    },
  );
});

describe("#1611: the traceparent a head checkpoint holds", () => {
  const VALID = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
  const headOf = (channelValues: Record<string, unknown> | undefined): HeadCheckpoint =>
    ({ checkpoint: { channel_values: channelValues } }) as unknown as HeadCheckpoint;

  it("is the trimmed valid one the state keeps", () => {
    expect(traceparentOfHead(headOf({ lastPassTraceparent: ` ${VALID} ` }))).toBe(VALID);
  });

  it("is none for no checkpoint, no state, no key or a broken value", () => {
    expect(traceparentOfHead(undefined)).toBeUndefined();
    expect(traceparentOfHead(headOf(undefined))).toBeUndefined();
    expect(traceparentOfHead(headOf({}))).toBeUndefined();
    expect(traceparentOfHead(headOf({ lastPassTraceparent: "garbage" }))).toBeUndefined();
  });
});
