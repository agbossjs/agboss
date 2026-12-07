/**
 * #863 PR C: which trigger may read the replay cache, and for how long (decisions 26 and 40): a person's own run for the
 * policy's ttl (24 hours when it names none); `protected` only when the policy opts in, bounded by it; a pull request only
 * from an attested cache (default 24 hours); a release and a schedule never; and `eval.replayCacheTtl` of `gates.yaml` is the line the ttl
 * is read from.
 */
import { JudgeGateTrigger } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { replayTtlMsOf } from "../../src/eval/replay-cli.js";

const HOUR = 3_600_000;

describe("replayTtlMsOf", () => {
  it("a local run: the policy's ttl, else 24 hours", () => {
    expect(
      replayTtlMsOf(JudgeGateTrigger.Local, { policyTtlMs: undefined, isAttested: false }),
    ).toBe(24 * HOUR);
    expect(
      replayTtlMsOf(JudgeGateTrigger.Local, { policyTtlMs: 2 * HOUR, isAttested: false }),
    ).toBe(2 * HOUR);
    expect(replayTtlMsOf(JudgeGateTrigger.Local, { policyTtlMs: 0, isAttested: false })).toBe(0);
  });

  it("protected: only what the policy opts in to — default 0, so a vendor's silent drift is never masked", () => {
    expect(
      replayTtlMsOf(JudgeGateTrigger.Protected, { policyTtlMs: undefined, isAttested: false }),
    ).toBe(0);
    expect(
      replayTtlMsOf(JudgeGateTrigger.Protected, { policyTtlMs: 6 * HOUR, isAttested: false }),
    ).toBe(6 * HOUR);
  });

  it("a pull request: nothing unless the cache is attested, then the policy's ttl (default 24 hours)", () => {
    expect(
      replayTtlMsOf(JudgeGateTrigger.PullRequest, { policyTtlMs: 6 * HOUR, isAttested: false }),
    ).toBe(0);
    expect(
      replayTtlMsOf(JudgeGateTrigger.PullRequest, { policyTtlMs: 6 * HOUR, isAttested: true }),
    ).toBe(6 * HOUR);
    expect(
      replayTtlMsOf(JudgeGateTrigger.PullRequest, { policyTtlMs: undefined, isAttested: true }),
    ).toBe(24 * HOUR);
    expect(
      replayTtlMsOf(JudgeGateTrigger.PullRequest, { policyTtlMs: undefined, isAttested: false }),
    ).toBe(0);
    expect(replayTtlMsOf(JudgeGateTrigger.PullRequest, { policyTtlMs: 0, isAttested: true })).toBe(
      0,
    );
  });

  it("a release and a schedule: never, whatever the policy or the attestation says", () => {
    for (const trigger of [JudgeGateTrigger.Release, JudgeGateTrigger.Schedule])
      for (const isAttested of [true, false])
        expect(replayTtlMsOf(trigger, { policyTtlMs: 24 * HOUR, isAttested })).toBe(0);
  });
});
