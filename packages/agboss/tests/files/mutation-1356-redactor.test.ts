/**
 * #1356 (files-pii mutation shard): which targets the built-in redactor accepts from its model (the kinds, and
 * "value" only when exact values were given), the caller its spend is billed under when a call fails, and
 * how many unknown targets a regions answer reports.
 */
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { sha256Of, type FileContent } from "../../src/files/file-bytes.js";
import { redacted } from "../../src/files/model-image-redactor-work.js";
import { regionsOf, UNKNOWN_TARGET } from "../../src/files/redaction-regions.js";
import { ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { withPartialSpend } from "../../src/models/transport/stream-partial.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";

const settings = {
  model: "test/redactor",
  temperature: 0,
  maxTokens: 100,
  thinking: "none" as const,
  cache: true,
  timeout: seconds(1),
  maxRetries: 0,
  price: { inputPerMillion: usd(1), outputPerMillion: usd(1) },
};

async function imageOf(): Promise<FileContent> {
  const bytes = await sharp({
    create: { width: 60, height: 40, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  return { mediaType: "image/png", bytes, sha256: sha256Of(bytes) };
}

const answer = (target: string) =>
  JSON.stringify({ regions: [{ target, x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] });
const optionsOf = (values: string[]) => ({
  targets: [PiiKind.CardNumber],
  values,
  signal: new AbortController().signal,
  tenantId: "acme",
});
const logOf = () => {
  const warn = vi.fn();
  return { warn, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never };
};

async function warningsOf(target: string, values: string[]): Promise<readonly unknown[][]> {
  const { warn, log } = logOf();
  await redacted(
    { model: new FakeListChatModel({ responses: [answer(target)] }), settings },
    "reader",
    await imageOf(),
    optionsOf(values),
    undefined,
    log,
  );
  return warn.mock.calls;
}

describe("#1356: the targets the redactor accepts", () => {
  it("a kind asked for is known; no warning", async () => {
    expect(await warningsOf("card-number", [])).toEqual([]);
  });

  it('"value" is known only when exact values were given', async () => {
    expect(await warningsOf("value", ["Dana Cohen"])).toEqual([]);
    expect(await warningsOf("value", [])).toHaveLength(1);
    expect(await warningsOf("Stryker was here", [])).toHaveLength(1);
    expect(await warningsOf("Stryker was here", ["Dana Cohen"])).toHaveLength(1);
    expect(await warningsOf("", ["Dana Cohen"])).toHaveLength(1);
  });

  it("a kind that was not asked for is unknown, painted, and not reported as found", async () => {
    const { warn, log } = logOf();
    const result = await redacted(
      { model: new FakeListChatModel({ responses: [answer("person-name")] }), settings },
      "reader",
      await imageOf(),
      optionsOf([]),
      undefined,
      log,
    );

    expect(result.found).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });
});

/** A failure that carries what the provider billed before it failed. */
const failure = (): Error => {
  const error = new Error("down");
  withPartialSpend(error, { usage: { ...ZERO_USAGE, inputTokens: 10, outputTokens: 5 } });
  return error;
};

describe("#1356: the redactor's spend", () => {
  it("a failed call is billed to files:redactor", async () => {
    const reported: UsageRecord[] = [];
    const frame = testFrame();
    const model = new FakeListChatModel({ responses: ["unused"] });
    model.invoke = () => Promise.reject(failure());

    await runInFrame(
      { ...frame, services: { ...frame.services, reportUsage: (record) => reported.push(record) } },
      async () =>
        redacted({ model, settings }, "reader", await imageOf(), optionsOf([])).catch(
          () => undefined,
        ),
    );

    expect(reported.map((record) => record.caller)).toEqual(["files:redactor"]);
  });
});

describe("#1356: how the regions' unknown targets are told", () => {
  const known = new Set(["card-number"]);
  const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 };

  it("the target of an unasked-for region is the fixed text, counted once told", () => {
    const told: number[] = [];

    const regions = regionsOf(
      JSON.stringify({
        regions: [
          { target: "x", ...box },
          { target: "y", ...box },
        ],
      }),
      known,
      10,
      (count) => told.push(count),
    );

    expect(UNKNOWN_TARGET).toBe("(unknown target)");
    expect(regions.map((region) => region.target)).toEqual([UNKNOWN_TARGET, UNKNOWN_TARGET]);
    expect(told).toEqual([2]);
  });

  it("nothing is told when every target is known", () => {
    const told: number[] = [];

    regionsOf(
      JSON.stringify({ regions: [{ target: "card-number", ...box }] }),
      known,
      10,
      (count) => told.push(count),
    );

    expect(told).toEqual([]);
  });
});
