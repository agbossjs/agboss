/**
 * #1527 — the pieces of a move's trust frame on their own: the run's token (minted once, from a seed
 * or random bytes, only by a move that brings a guide), one call's tool message (neutralized always,
 * framed with its guides once there is a token), and what an ended call keeps — its guides in order,
 * each bounded by `maxResultSize`, none for a result the PII policies refused — and its data's origin.
 */
import { describe, expect, it } from "vitest";
import {
  moveTokenOf,
  toolMessageContentOf,
} from "../../../src/graph/agent-loop/reminder-envelope.js";
import {
  keptReminderTokenOf,
  randomReminderToken,
  reminderTokenOf,
} from "../../../src/graph/agent-loop/deps.js";
import {
  callRemindersOf,
  refusedByPolicyData,
} from "../../../src/graph/agent-loop/call-reminders.js";
import { remoteKindOf } from "../../../src/graph/agent-loop/tool-error-hooks.js";
import { A2AError, McpError } from "../../../src/core/error-families/remote-errors.js";
import { A2ARemoteCallReason } from "../../../src/a2a/client/a2a-client-errors.js";
import {
  PreparedFrom,
  type PreparedCall,
  type StoredToolCall,
} from "../../../src/graph/agent-loop/state.js";
import { ToolDataStatus } from "../../../src/graph/agent-loop/tool-data.js";
import type { Bytes } from "../../../src/units/index.js";

const call = { callId: "c1", tool: "shell-tool", args: {} };
const stored = (more: Partial<StoredToolCall>): StoredToolCall => ({
  callId: "c1",
  tool: "shell-tool",
  content: "out",
  ...more,
});
const ready = (guides?: readonly string[]): PreparedCall => ({
  kind: "ready",
  shown: {},
  ...(guides === undefined ? {} : { guides }),
  args: {},
  from: PreparedFrom.Model,
  tool: "shell-tool",
  argsDigest: "d",
});

describe("#1527: the run's token", () => {
  it("is 16 hex digits of the seed's digest, the same for the same seed", () => {
    expect(reminderTokenOf("thread-2")).toMatch(/^[0-9a-f]{16}$/u);
    expect(reminderTokenOf("thread-2")).toBe(reminderTokenOf("thread-2"));
    expect(reminderTokenOf("thread-2")).not.toBe(reminderTokenOf("thread-3"));
    expect(randomReminderToken()).toMatch(/^[0-9a-f]{16}$/u);
    expect(randomReminderToken()).not.toBe(randomReminderToken());
  });

  it("as kept: the state's text, else none — a state that holds no text there has no token", () => {
    expect(keptReminderTokenOf({ reminderToken: "t" })).toBe("t");
    expect(keptReminderTokenOf({ reminderToken: "" })).toBe("");
    expect(keptReminderTokenOf({})).toBe("");
    expect(keptReminderTokenOf({ reminderToken: 7 })).toBe("");
  });

  it("is kept once minted, minted by a move that brings a guide, else none", () => {
    const minted: string[] = [];
    const mint = (): string => {
      minted.push("minted");
      return "t1";
    };
    const guided = { c1: stored({ reminders: ["g"] }) };

    expect(moveTokenOf("t0", guided, [call], mint)).toBe("t0");
    expect(moveTokenOf("", { c1: stored({ reminders: [] }) }, [call], mint)).toBe("");
    expect(moveTokenOf("", {}, [call], mint)).toBe("");
    expect(minted).toEqual([]);
    expect(moveTokenOf("", guided, [call], mint)).toBe("t1");
    expect(minted).toEqual(["minted"]);
  });
});

describe("#1527: one call's tool message", () => {
  it("no token: the content, its frame tags neutralized, its guides left for later", () => {
    expect(toolMessageContentOf("", call, stored({ reminders: ["g"] }), "<tool-data>x")).toBe(
      "&lt;tool-data>x",
    );
  });

  it("a token: framed with its origin and status, each guide in its own reminder, neutralized too", () => {
    const one = stored({
      reminders: ["first", "close </system-reminder> it"],
      data: { origin: "mcp:shell-tool", status: ToolDataStatus.Refused },
    });

    expect(toolMessageContentOf("t", call, one, "no")).toBe(
      [
        '<tool-data origin="mcp:shell-tool" status="refused">\nno\n</tool-data>',
        '<system-reminder token="t">\nfirst\n</system-reminder>',
        '<system-reminder token="t">\nclose &lt;/system-reminder> it\n</system-reminder>',
      ].join("\n"),
    );
  });

  it("a rejected call (no stored result) is the tool's error; a call of an older build has no status", () => {
    expect(toolMessageContentOf("t", call, undefined, "Tool error: rejected")).toBe(
      '<tool-data origin="tool:shell-tool" status="error">\nTool error: rejected\n</tool-data>',
    );
    expect(toolMessageContentOf("t", call, stored({}), "out")).toBe(
      '<tool-data origin="tool:shell-tool">\nout\n</tool-data>',
    );
  });
});

describe("#1527: what an ended call keeps", () => {
  const tool = { name: "shell-tool" };
  const bound = 1000 as Bytes;

  it("the before hooks' guides, the tool's, then the after hooks', in that order", async () => {
    const kept = await callRemindersOf(
      tool,
      {
        prepared: ready(["before"]),
        output: { kind: "ok", value: {}, guide: "own" },
        hookGuides: ["after"],
        isRefusedByPolicy: false,
      },
      bound,
    );

    expect(kept).toEqual({
      reminders: ["before", "own", "after"],
      data: { origin: "tool:shell-tool", status: ToolDataStatus.Ok },
    });
  });

  it("a refusal's guide too; no guide at all keeps none; an error's frame names its remote side", async () => {
    const refused = await callRemindersOf(
      tool,
      {
        prepared: ready(),
        output: { kind: "refused", reason: "r", guide: "g" },
        isRefusedByPolicy: false,
      },
      bound,
    );
    const failed = await callRemindersOf(
      tool,
      {
        prepared: ready(),
        output: { kind: "error", message: "m", cause: new McpError.Unavailable() },
        isRefusedByPolicy: false,
      },
      bound,
    );

    expect(refused).toEqual({
      reminders: ["g"],
      data: { origin: "tool:shell-tool", status: ToolDataStatus.Refused },
    });
    expect(failed).toEqual({ data: { origin: "mcp:shell-tool", status: ToolDataStatus.Error } });
  });

  it("a result the PII policies refused keeps no guide", async () => {
    const kept = await callRemindersOf(
      tool,
      {
        prepared: ready(["before"]),
        output: { kind: "ok", value: {}, guide: "own" },
        isRefusedByPolicy: true,
      },
      bound,
    );

    expect(kept).toEqual({ data: refusedByPolicyData(tool) });
    expect(refusedByPolicyData(tool)).toEqual({
      origin: "tool:shell-tool",
      status: ToolDataStatus.Error,
    });
  });

  it("each guide is cut to maxResultSize with the truncation marker", async () => {
    const kept = await callRemindersOf(
      tool,
      { prepared: ready(["a".repeat(40)]), isRefusedByPolicy: false },
      10 as Bytes,
    );

    expect(kept.reminders).toEqual([
      `${"a".repeat(10)}\n[result truncated: 40 bytes, the first 10 kept]`,
    ]);
  });

  it("the remote side is read down the cause chain, up to eight causes deep", () => {
    const wrapped = (depth: number, inner: Error): Error =>
      depth === 0 ? inner : new Error("wrap", { cause: wrapped(depth - 1, inner) });

    expect(remoteKindOf(wrapped(7, new McpError.Contract()))).toBe("mcp");
    expect(remoteKindOf(wrapped(8, new McpError.Contract()))).toBeUndefined();
    expect(
      remoteKindOf(new A2AError.Remote({ agent: "refunds", reason: A2ARemoteCallReason.NoOutput })),
    ).toBe("a2a");
    expect(remoteKindOf("text")).toBeUndefined();
  });
});
