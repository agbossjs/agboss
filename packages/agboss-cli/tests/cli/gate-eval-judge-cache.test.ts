/**
 * #1464, #871: a cached Judge Gate verdict is never reused by a gate. The cache lives in the working tree, which a
 * change under review can write: a poisoned entry that carries every digest must not skip the gate on any trigger
 * `gate run` asks for, whatever `judgeGateTtl` the policy names.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JudgeGateTrigger,
  judgeGateCacheEntryOf,
  judgeGateCacheHitOf,
} from "@agboss/core/internal";
import { JudgeGateOutcome, JudgeGateProfile } from "@agboss/core/eval";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { ttlOf } from "../../src/eval/judge-gate-cli.js";

type JudgeGateReport = Parameters<typeof judgeGateCacheEntryOf>[3];
const DAY = 24 * 3600 * 1000;
const GATE_TRIGGERS = [
  JudgeGateTrigger.PullRequest,
  JudgeGateTrigger.Protected,
  JudgeGateTrigger.Release,
  JudgeGateTrigger.Schedule,
] as const;

const context: CommandContext = {
  command: "eval run",
  values: {},
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    cwd: ".",
    stdinIsTTY: true,
  },
  say: () => undefined,
  warn: () => undefined,
};

const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-gate-eval-cache-"));
  writeFileSync(join(dir, "gates.yaml"), "eval: { judgeGateTtl: 24h }\n");
  return dir;
};

const want = {
  itemId: "judge:j",
  surfaceHash: "s",
  fixturesDigest: "f",
  profile: JudgeGateProfile.Strict,
};
const report = {
  outcome: JudgeGateOutcome.Reliable,
  profile: JudgeGateProfile.Strict,
} as JudgeGateReport;
const now = new Date();
const poisoned = judgeGateCacheEntryOf("judge:j", "s", "f", report, now);

describe("a poisoned Judge Gate cache entry is not reused by a gate", () => {
  it("a person's own local run trusts a fresh entry bound to the same surface (the control)", () => {
    const ttl = ttlOf(context, root(), JudgeGateTrigger.Local);

    expect(ttl).toBe(DAY);
    expect(judgeGateCacheHitOf(poisoned, want, now, ttl)).toBe(report);
  });

  it("no trigger of gate run reads it, with a policy that asks for 24h", () => {
    for (const trigger of GATE_TRIGGERS) {
      const ttl = ttlOf(context, root(), trigger);

      expect(ttl, trigger).toBe(0);
      expect(judgeGateCacheHitOf(poisoned, want, now, ttl), trigger).toBeUndefined();
    }
  });
});
