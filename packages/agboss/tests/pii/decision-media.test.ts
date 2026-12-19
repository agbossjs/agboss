/**
 * #1703 AC5 (security, fail closed): under PII policies an audio, a video, a file (and an image of
 * a kind PII has no exemption for) cannot be masked, so it reaches a decision model only where a
 * file view already let its bytes through; any other is refused before the call. Without policies
 * nothing changes.
 */
import { describe, expect, it, vi } from "vitest";
import { JudgeVerdict } from "../../src/components/judge-decorators.js";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { LiveDecisionModel, type DecisionService } from "../../src/components/decision-model.js";
import { markRedacted, type FilePiece } from "../../src/files/file-pieces.js";
import { inToolCallFrame, runInFrame } from "../../src/flow/context/frame.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import { meteredModel } from "../../src/graph/agent-loop/judge-model.js";
import { verdictRecordOf } from "../../src/graph/agent-loop/judge-verdict-record.js";
import type { MediaSentRecord } from "../../src/flow/runtime/step-records.js";
import { StoredJudgeVerdict } from "../../src/infrastructure/stored-record-parts.js";
import { JudgeReading } from "../../src/graph/agent-loop/judge-reading.js";
import { Decision } from "../../src/index.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import { assertMaskable } from "../../src/pii/decision-media-guard.js";
import { withModelReading, type ModelReadingMask } from "../../src/pii/model-boundary.js";
import { testExecutionContext } from "../../src/testing/index.js";
import { usageRecord } from "../helpers.js";

const B64 = "QUJD";
const AUDIO = Decision.audio(`data:audio/wav;base64,${B64}`);
const VIDEO = Decision.video(`data:video/mp4;base64,${B64}`);
const FILE = Decision.file(`data:application/pdf;base64,${B64}`, "a.pdf");
const GIF = Decision.image(`data:image/gif;base64,${B64}`);
const PNG = Decision.image(`data:image/png;base64,${B64}`);
const questions = { q: Decision.boolean("Is it?") };

/** `request` as a call that asserts it can be masked. */
const maskable = (request: unknown, allowed?: ReadonlySet<string>) => (): void => {
  assertMaskable(request, allowed);
};

const mask: ModelReadingMask = (texts) => Promise.resolve({ texts, tokens: {}, usage: [] });

describe("AC5: bytes that cannot be masked are refused under PII policies", () => {
  it.each([
    ["an audio", AUDIO, "audio/wav"],
    ["a video", VIDEO, "video/mp4"],
    ["a file", FILE, "application/pdf"],
    ["an image PII has no exemption for", GIF, "image/gif"],
  ])("%s is refused before the call, naming its media type", (_, part, mediaType) => {
    const refusal = (): void => {
      assertMaskable({ state: ["text", part], questions });
    };

    expect(refusal).toThrow(DecisionError.InvalidRequest);
    expect(refusal).toThrow(mediaType);
    expect(refusal).toThrow(/cannot be masked/u);
  });

  it("a part nested in a JSON state is refused as well: nothing is passed on as text either", () => {
    expect(() => {
      assertMaskable({ state: { deep: [{ more: AUDIO }] }, questions });
    }).toThrow(DecisionError.InvalidRequest);
  });

  it("a media part given by an address is refused, never fetched or passed", () => {
    const address = { type: "video_url", video_url: { url: "https://x.test/a.mp4" } };

    expect(maskable({ state: [address], questions })).toThrow(/unknown|x\.test|cannot/u);
  });

  it("png, jpeg and webp images keep today's rule: passed as they are", () => {
    expect(maskable({ state: ["t", PNG], questions })).not.toThrow();
  });

  it("text that names a media type, and an object that is not typed as media, is no media part", () => {
    const state = ["a file of type input_audio", { type: "note", name: "x" }, { kind: "file" }];

    expect(maskable({ state, questions })).not.toThrow();
  });

  it("a part whose payload is allowed (a piece of a file a view let through) passes; others still do not", () => {
    const allowed = new Set([`data:application/pdf;base64,${B64}`, B64]);

    expect(maskable({ state: [AUDIO, FILE], questions }, allowed)).not.toThrow();
    expect(maskable({ state: [VIDEO], questions }, allowed)).toThrow(DecisionError.InvalidRequest);
  });
});

describe("AC5: the judge's reading refuses before it masks, and passes the allowed bytes untouched", () => {
  it("an unallowed audio is refused", async () => {
    const reading = new JudgeReading(mask);

    await expect(reading.request({ state: ["t", AUDIO], questions })).rejects.toBeInstanceOf(
      DecisionError.InvalidRequest,
    );
  });

  it("an allowed audio and file go on as they are, the text around them is masked", async () => {
    const reading = new JudgeReading(async (texts) => ({
      texts: texts.map((text) => text.replaceAll("secret", "<x>")),
      tokens: {},
      usage: [],
    }));

    const request = await reading.request(
      { state: ["a secret", AUDIO, FILE], questions },
      new Set([B64, `data:application/pdf;base64,${B64}`]),
    );

    expect(request.state).toEqual(["a <x>", AUDIO, FILE]);
  });
});

describe("AC5: a judge's decide under PII policies (meteredModel)", () => {
  const piece = (kind: "audio" | "file"): FilePiece =>
    kind === "audio"
      ? { kind: "audio", mediaType: "audio/wav", data: B64 }
      : { kind: "file", mediaType: "application/pdf", data: B64, filename: "a.pdf" };

  const judgeOf = (
    decide: ReturnType<typeof vi.fn>,
    withMask: ModelReadingMask | undefined,
    pieces: readonly FilePiece[],
  ) =>
    meteredModel(
      { name: "grounded", binding: { kind: ModelKind.Decisions, model: "m", decide } as never },
      [],
      withMask,
      pieces,
    );
  const answering = () =>
    vi.fn((_request: unknown) => Promise.resolve({ answers: {}, usage: usageRecord("decide", 0) }));

  it("a hand-built audio is refused before the model is asked", async () => {
    const decide = answering();

    await expect(
      judgeOf(decide, mask, []).decide({ state: ["t", AUDIO], questions }),
    ).rejects.toBeInstanceOf(DecisionError.InvalidRequest);
    expect(decide).not.toHaveBeenCalled();
  });

  it("the pieces of the files a view let through reach the model, as their wire parts", async () => {
    const decide = answering();

    await judgeOf(decide, mask, [piece("audio"), piece("file")]).decide({ state: "t", questions });

    expect(decide).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0]?.[0]).toMatchObject({
      state: [
        "t",
        { type: "input_audio", input_audio: { data: B64, format: "wav" } },
        { type: "file", file: { filename: "a.pdf" } },
      ],
    });
  });

  it("without PII policies nothing changes: a hand-built audio goes to the model", async () => {
    const decide = answering();

    await judgeOf(decide, undefined, []).decide({ state: ["t", AUDIO, VIDEO, FILE], questions });

    expect(decide.mock.calls[0]?.[0]).toMatchObject({ state: ["t", AUDIO, VIDEO, FILE] });
  });
});

describe("AC5: a DecisionModel asked inside a tool of an agent with PII policies", () => {
  const frameOf = () => {
    const agent = testExecutionContext({ executionId: "exec-1" });
    const { executionId, threadId, ownerId, workflow, tenant } = agent;
    return {
      execution: {
        executionId,
        threadId,
        ownerId,
        signal: agent.signal,
        workflow,
        tenant,
        values: {},
      },
      step: agent.step,
    };
  };
  const ask = (service: DecisionService, state: unknown, reading: ModelReadingMask | undefined) =>
    withModelReading(reading, () =>
      runInFrame(frameOf(), () =>
        inToolCallFrame("call_1", { reportUsage: vi.fn() }, () =>
          new LiveDecisionModel("tool:x", service).decide({ state: state as never, questions }),
        ),
      ),
    );
  const service = () =>
    vi.fn<DecisionService>(() =>
      Promise.resolve({
        answers: { q: { type: "boolean", probability: 0.9 } },
        usage: { ...usageRecord("decision:x", 0), ...ZERO_USAGE },
      }),
    );

  it("a media part is refused before the service is asked", async () => {
    const asked = service();

    await expect(ask(asked, ["t", VIDEO], mask)).rejects.toBeInstanceOf(
      DecisionError.InvalidRequest,
    );
    expect(asked).not.toHaveBeenCalled();
  });

  it("without policies the media goes as it is", async () => {
    const asked = service();

    await ask(asked, ["t", VIDEO], undefined);

    expect(asked).toHaveBeenCalledOnce();
  });
});

describe("AC5 audit: each unmasked media part sent under PII policies is on the step's record", () => {
  const pieces: readonly FilePiece[] = [
    { kind: "audio", mediaType: "audio/wav", data: B64 },
    { kind: "file", mediaType: "application/pdf", data: B64, filename: "secret-name.pdf" },
    { kind: "image", mediaType: "image/png", data: B64 },
  ];
  const decideOk = () =>
    vi.fn((_request: unknown) => Promise.resolve({ answers: {}, usage: usageRecord("decide", 0) }));
  const run = async (withMask: ModelReadingMask | undefined, state: unknown, given = pieces) => {
    const media: MediaSentRecord[] = [];
    const decide = decideOk();
    const model = meteredModel(
      {
        name: "grounded",
        binding: { kind: ModelKind.Decisions, model: "gemini", decide } as never,
      },
      [],
      withMask,
      given,
      undefined,
      media,
    );
    const outcome = await model.decide({ state: state as never, questions }).then(
      () => "sent",
      () => "refused",
    );
    return { media, outcome, decide };
  };

  it("one record per part sent: media type, model and caller; the exempt png is not one", async () => {
    const { media } = await run(mask, "t");

    expect(media).toEqual([
      { mediaType: "audio/wav", model: "gemini", caller: "judge:grounded" },
      { mediaType: "application/pdf", model: "gemini", caller: "judge:grounded" },
    ]);
  });

  it("never the bytes or the file name", async () => {
    const { media } = await run(mask, "t");

    const text = JSON.stringify(media);
    expect(text).not.toContain(B64);
    expect(text).not.toContain("secret-name");
  });

  it("no record without a PII policy", async () => {
    const { media, outcome } = await run(undefined, "t");

    expect(outcome).toBe("sent");
    expect(media).toEqual([]);
  });

  it("no record on a refusal: nothing was sent", async () => {
    const { media, outcome, decide } = await run(mask, ["t", VIDEO], []);

    expect(outcome).toBe("refused");
    expect(media).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
  });

  it("the verdict's record keeps them, and the stored shape reads them back", () => {
    const media: MediaSentRecord[] = [
      { mediaType: "audio/wav", model: "gemini", caller: "judge:grounded" },
    ];

    const record = verdictRecordOf("grounded", 0, JudgeVerdict.passed(), media);

    expect(record.media).toEqual(media);
    expect(StoredJudgeVerdict.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(verdictRecordOf("grounded", 0, JudgeVerdict.passed())).not.toHaveProperty("media");
  });
});

describe("review 1: a media-typed part of any shape the guard does not know is refused, allowed or not", () => {
  const allowed = new Set(["https://x.test/a.png", "file_1", `data:image/gif;base64,${B64}`]);

  it.each([
    [
      "an image_url that is a plain string",
      { type: "image_url", image_url: "https://x.test/a.png" },
    ],
    ["an image by an address", { type: "image_url", image_url: { url: "https://x.test/a.png" } }],
    ["a file by file_id", { type: "file", file: { file_id: "file_1" } }],
    ["a file by file_url", { type: "file", file: { file_url: "https://x.test/a.pdf" } }],
    [
      "a file with an extra key",
      {
        type: "file",
        file: { file_data: `data:application/pdf;base64,${B64}`, filename: "a", extra: 1 },
      },
    ],
    ["a part with an extra top-level key", { ...GIF, note: "x" }],
    ["a video by an address", { type: "video_url", video_url: { url: "https://x.test/a.mp4" } }],
    ["an audio with no format", { type: "input_audio", input_audio: { data: B64 } }],
  ])("%s", (_, part) => {
    expect(maskable({ state: ["t", part], questions }, allowed)).toThrow(
      DecisionError.InvalidRequest,
    );
  });
});

describe("review 2: the tool's decision is checked and sent as serialised", () => {
  const frameOf = () => {
    const agent = testExecutionContext({ executionId: "exec-1" });
    const { executionId, threadId, ownerId, workflow, tenant } = agent;
    return {
      execution: {
        executionId,
        threadId,
        ownerId,
        signal: agent.signal,
        workflow,
        tenant,
        values: {},
      },
      step: agent.step,
    };
  };
  const ask = (service: DecisionService, state: unknown) =>
    withModelReading(mask, () =>
      runInFrame(frameOf(), () =>
        inToolCallFrame("call_1", { reportUsage: vi.fn() }, () =>
          new LiveDecisionModel("tool:x", service).decide({ state: state as never, questions }),
        ),
      ),
    );

  it("a toJSON that turns into an audio part is refused: the serialised form is what is checked", async () => {
    const asked = vi.fn<DecisionService>();
    const sneaky = { note: "plain", toJSON: () => ({ smuggled: AUDIO }) };

    await expect(ask(asked, sneaky)).rejects.toBeInstanceOf(DecisionError.InvalidRequest);
    expect(asked).not.toHaveBeenCalled();
  });

  it("what the service gets is the checked copy: a toJSON that differs between calls cannot change it", async () => {
    let calls = 0;
    const flipping = { toJSON: () => ({ n: (calls += 1) }) };
    const asked = vi.fn<DecisionService>(() =>
      Promise.resolve({
        answers: { q: { type: "boolean", probability: 0.9 } },
        usage: usageRecord("decision:x", 0),
      }),
    );

    await ask(asked, flipping);

    expect(asked.mock.calls[0]?.[0].request.state).toEqual({ n: 1 });
    expect(calls).toBe(1);
  });
});

describe("review 3: a file's name is masked like any text the model reads", () => {
  it("the name of an allowed file goes through the reading; the bytes do not", async () => {
    const seen: string[] = [];
    const reading = new JudgeReading(async (texts) => {
      seen.push(...texts);
      return {
        texts: texts.map((text) => text.replaceAll("alice", "<name>")),
        tokens: {},
        usage: [],
      };
    });
    const part = Decision.file(`data:application/pdf;base64,${B64}`, "alice-contract.pdf");

    const request = await reading.request(
      { state: ["t", part], questions },
      new Set([`data:application/pdf;base64,${B64}`]),
    );

    expect(request.state).toEqual([
      "t",
      {
        type: "file",
        file: { file_data: `data:application/pdf;base64,${B64}`, filename: "<name>-contract.pdf" },
      },
    ]);
    expect(seen).toContain("alice-contract.pdf");
    expect(seen.join()).not.toContain(B64);
  });
});

describe("review 7: a redacted copy is not counted as unmasked", () => {
  it("a redacted piece reaches the model and is on no record; an original is", async () => {
    const redacted = markRedacted([
      { kind: "file", mediaType: "application/pdf", data: B64, filename: "r.pdf" } as const,
    ]);
    const original: FilePiece = { kind: "audio", mediaType: "audio/wav", data: B64 };
    const media: MediaSentRecord[] = [];
    const decide = vi.fn((_request: unknown) =>
      Promise.resolve({ answers: {}, usage: usageRecord("decide", 0) }),
    );
    const model = meteredModel(
      { name: "g", binding: { kind: ModelKind.Decisions, model: "m", decide } as never },
      [],
      mask,
      [...redacted, original],
      undefined,
      media,
    );

    await model.decide({ state: "t", questions });

    expect(decide).toHaveBeenCalledOnce();
    expect(media.map((each) => each.mediaType)).toEqual(["audio/wav"]);
  });
});
