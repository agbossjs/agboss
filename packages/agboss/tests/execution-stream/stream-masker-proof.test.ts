/**
 * Review 0.1.4 (PR 1774, I1–I4): what the masker shows is the text its proof was made with, never a second answer; a
 * cut made before is held against the text that came after it, so a bound declared too small, or a detector that reads
 * context, fails closed as soon as the text at hand shows it; and a text that comes faster than it is looked at is cut
 * window by window, not failed.
 */
import { describe, expect, it } from "vitest";
import { PiiAction, type PiiMatch } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { BACKLOG_CAP, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { VirtualClock } from "../../src/testing/clock.js";

type Find = (text: string) => readonly PiiMatch[] | Promise<readonly PiiMatch[]>;

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
const matchesOf =
  (pattern: RegExp): Find =>
  (text) =>
    [...text.matchAll(pattern)].map((found) => ({
      start: found.index,
      end: found.index + found[0].length,
    }));

function rig(findMatches: Find, maxMatchLength: number) {
  const clock = new VirtualClock();
  const violations: string[] = [];
  const policy = runtimePolicyOf({
    meta: { name: "proof-pii-policy", action: PiiAction.mask(), maxMatchLength, deps: [] },
    instance: { findMatches },
    key: "k",
    clock,
    onViolation: (name) => violations.push(name),
  });
  const mask = observabilityMaskOf(new PiiPolicySet([policy], "field-key"), undefined, clock);
  const out: string[] = [];
  return {
    out,
    violations,
    masker: new StreamObservabilityMasker(mask, (delta) => out.push(delta), false),
  };
}

async function said(made: ReturnType<typeof rig>, text: string, size: number): Promise<string> {
  for (let at = 0; at < text.length; at += size) {
    made.masker.push(text.slice(at, at + size));
    await turn();
  }
  await made.masker.end();
  return made.out.join("");
}

const words = (count: number): string => "Some plain words here. ".repeat(count);

describe("I1: a bound declared too small", () => {
  it("is told as soon as the whole match is at hand, and the rest of the attempt is MASK_FAILED", async () => {
    const made = rig(matchesOf(/BEGIN [\s\S]*?END/gu), 64);

    const shown = await said(made, `BEGIN ${words(20)}END. The tail of it. ${words(20)}`, 8);

    expect(made.violations).toContain("proof-pii-policy");
    expect(shown.endsWith(MASK_FAILED)).toBe(true);
    expect(shown).not.toContain("END");
    expect(shown).not.toContain("tail");
  });
});

describe("I2: a detector that reads context before its match", () => {
  it("finds it in the text kept behind the cut", async () => {
    const made = rig(matchesOf(/(?<=Patients:[\s\S]*)\b[A-Z][a-z]+ [A-Z][a-z]+\b/gu), 40);
    const filler = "seen by the ward today. ".repeat(12);

    const shown = await said(made, `Patients: ${filler}Alice Smith came. ${filler}`, 6);

    expect(shown).not.toContain("Alice");
    expect(shown).not.toContain("Smith");
  });

  it("whose context has left the text at hand contradicts what was shown: MASK_FAILED, never raw", async () => {
    const made = rig(matchesOf(/(?<=Patients:[\s\S]*)\bAlice\b/gu), 40);
    const filler = "seen by the ward today. ".repeat(12);

    const shown = await said(made, `Patients: ${filler}Alice came. ${filler.repeat(4)}`, 6);

    expect(shown).not.toContain("Alice");
    expect(shown).toContain(MASK_FAILED);
  });
});

describe("I3: what was proven is what is shown", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])(
    "a detector that misses on call %i alone never shows the address",
    async (missed) => {
      let calls = 0;
      const find = matchesOf(/[a-z]+@example\.com/gu);
      const made = rig((text) => {
        calls += 1;
        return calls === missed ? [] : find(text);
      }, 40);

      const shown = await said(made, `${words(3)}Mail alice@example.com now. ${words(20)}`, 8);

      expect(shown).not.toContain("alice@");
    },
  );
});

describe("I4: a text that comes faster than it is looked at", () => {
  const long = words(Math.ceil((WINDOW_CAP * 1.2) / 23));

  it("said in one chunk past the window's cap is shown whole", async () => {
    const made = rig(matchesOf(/SECRET/gu), 64);
    const text = `${long}A SECRET. ${long}`;

    made.masker.push(text);
    await made.masker.end();

    expect(made.out.join("")).toBe(text.replace("SECRET", "<proof>"));
  });

  it("said while the detector is still being asked is shown whole", async () => {
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const made = rig(async () => {
      await gate;
      return [];
    }, 64);

    for (let at = 0; at < long.length; at += 200) made.masker.push(long.slice(at, at + 200));
    await turn();
    answer();
    await made.masker.end();

    expect(made.out.join("")).toBe(long);
  });

  it("a backlog past its own cap is dropped: MASK_FAILED, never raw", async () => {
    const made = rig(() => new Promise<readonly PiiMatch[]>(() => undefined), 64);
    const chunk = words(1000);

    for (let at = 0; at <= BACKLOG_CAP; at += chunk.length) made.masker.push(chunk);

    expect(made.out.join("")).not.toContain("plain");
  });

  it("a backlog past its cap ends the attempt as MASK_FAILED", async () => {
    const made = rig(matchesOf(/SECRET/gu), 64);

    made.masker.push("plain. ".repeat(Math.ceil(BACKLOG_CAP / 7) + 1));
    made.masker.push("and more");
    await made.masker.end();

    expect(made.out.every((delta) => delta === MASK_FAILED)).toBe(true);
    expect(made.out.length).toBeGreaterThan(0);
  });
});
