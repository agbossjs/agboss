/**
 * #1703 AC3 and AC5 on the wire: the language limits no question count, size, duration or media
 * type of a decision; what the provider refuses (400, 413, 422) comes back as a `DecisionError`
 * with its status and its words, and the media parts leave in the exact wire shapes.
 */
import { describe, expect, it, vi } from "vitest";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { Decision } from "../../src/index.js";
import { createModelGateway } from "../../src/llm/gateway.js";
import { createJevClient, JevApiError } from "../../src/llm/jev-client.js";
import { fakeChatFactory } from "../helpers.js";

const BASE = "https://gateway.test/api/v1";
const KEY = "sk-secret-key-0123456789";
const MODEL = "google/gemini-decision-2";
const B64 = "QUJD";

type Fetch = typeof fetch;

/** The JSON text a client posted. */
const bodyOf = (init: RequestInit | undefined): string =>
  typeof init?.body === "string" ? init.body : "";

/** A gateway over the real Jev client and a stubbed fetch; `reply` answers each call. */
function gatewayWith(reply: (body: unknown) => Response) {
  const fetchImpl = vi.fn<Fetch>((_url, init) => Promise.resolve(reply(JSON.parse(bodyOf(init)))));
  const jevClient = createJevClient({ apiKey: KEY, baseUrl: BASE }, fetchImpl);
  const gateway = createModelGateway({ chatModel: fakeChatFactory({}), jevClient });
  const sent = (): Record<string, unknown> =>
    JSON.parse(bodyOf(fetchImpl.mock.calls[0]?.[1])) as Record<string, unknown>;
  return { gateway, fetchImpl, sent };
}

const answeringAll = (body: unknown): Response => {
  const { questions } = body as { questions: Record<string, unknown> };
  const answers = Object.fromEntries(
    Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.5 }]),
  );
  return new Response(JSON.stringify({ model: MODEL, answers }), { status: 200 });
};

const decide = (
  gateway: ReturnType<typeof gatewayWith>["gateway"],
  request: Parameters<ReturnType<typeof gatewayWith>["gateway"]["decide"]>[0]["request"],
) => gateway.decide({ caller: "decision:test", model: MODEL, request });

describe("AC3: no limit of questions in the language", () => {
  it.each([201, 1000])("%i questions go in one call, as asked", async (count) => {
    const { gateway, fetchImpl, sent } = gatewayWith(answeringAll);
    const questions = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`q${String(i)}`, Decision.boolean("Is it?")]),
    );

    const outcome = await decide(gateway, { state: "s", questions });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(Object.keys(sent().questions as object)).toHaveLength(count);
    expect(Object.keys(outcome.answers)).toHaveLength(count);
  });

  it("a decision with no question is still refused before any call (structure)", async () => {
    const { gateway, fetchImpl } = gatewayWith(answeringAll);

    await expect(decide(gateway, { state: "s", questions: {} })).rejects.toBeInstanceOf(
      DecisionError.InvalidRequest,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("AC3: what the provider refuses is a typed DecisionError with its status and words", () => {
  const refusing = (status: number, body: string) =>
    gatewayWith(() => new Response(body, { status }));
  const one = { state: "s", questions: { q: Decision.boolean("Is it?") } };

  it.each([400, 413, 422])(
    "%i: DecisionError.InvalidRequest, the status in its details",
    async (status) => {
      const { gateway } = refusing(
        status,
        JSON.stringify({ error: { message: "too many questions: at most 64", code: status } }),
      );

      const error = await decide(gateway, one).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DecisionError.InvalidRequest);
      expect(error).toMatchObject({
        code: "model.decision.invalid-request",
        message: `Decisions API ${String(status)}: too many questions: at most 64`,
        details: { status },
      });
    },
  );

  it("a body that is no JSON is the provider's words as they are", async () => {
    const { gateway } = refusing(413, "Payload Too Large");

    await expect(decide(gateway, one)).rejects.toMatchObject({
      message: "Decisions API 413: Payload Too Large",
      details: { status: 413 },
    });
  });

  it("neither the key nor the bytes of the state an error echoes are in its message", async () => {
    const echoed = "A".repeat(300);
    const { gateway } = refusing(
      422,
      JSON.stringify({ error: { message: `bad ${KEY} in data:video/mp4;base64,${echoed} end` } }),
    );

    const error = await decide(gateway, one).catch((caught: unknown) => caught);

    const { message } = error as Error;
    expect(message).not.toContain(KEY);
    expect(message).not.toContain("AAAAAAAAAA");
    expect(message).toBe("Decisions API 422: bad [key] in data:video/mp4;base64,[bytes] end");
  });

  it("another status stays the provider's fault: JevApiError with its status", async () => {
    const { gateway } = refusing(402, "insufficient credits");

    const error = await decide(gateway, one).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JevApiError);
    expect(error).toMatchObject({ status: 402 });
  });
});

describe("AC5: media parts leave in the exact wire shapes", () => {
  it("image, audio, video and file parts go as given in the top-level state", async () => {
    const { gateway, sent } = gatewayWith(answeringAll);
    const state = [
      "Describe it",
      Decision.image(`data:image/png;base64,${B64}`),
      Decision.audio(`data:audio/wav;base64,${B64}`),
      Decision.video(`data:video/mp4;base64,${B64}`),
      Decision.file(`data:application/pdf;base64,${B64}`, "a.pdf"),
    ];

    await decide(gateway, { state, questions: { q: Decision.boolean("Is it?") } });

    expect(sent().state).toEqual([
      "Describe it",
      { type: "image_url", image_url: { url: `data:image/png;base64,${B64}` } },
      { type: "input_audio", input_audio: { data: B64, format: "wav" } },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${B64}` } },
      {
        type: "file",
        file: { file_data: `data:application/pdf;base64,${B64}`, filename: "a.pdf" },
      },
    ]);
  });
});

describe("review 4 and 5: what a provider says is scrubbed for every status", () => {
  const refusing = (status: number, body: string, headers?: Record<string, string>) => {
    const fetchImpl = vi.fn<Fetch>(() => Promise.resolve(new Response(body, { status })));
    return createJevClient(
      { apiKey: KEY, baseUrl: BASE, headers },
      fetchImpl,
    )({
      model: MODEL,
      state: "s",
      questions: { q: Decision.boolean("Is it?") },
    }).then(
      () => new Error("not refused"),
      (caught: unknown) => caught as Error,
    );
  };
  const run = "QUJD".repeat(40);

  it("a 402/500 message and its kept body carry neither the key nor echoed bytes", async () => {
    for (const status of [402, 500, 503]) {
      const error = await refusing(status, `bad ${KEY} ${run}`);

      expect(error).toBeInstanceOf(JevApiError);
      expect(error.message).toBe(`Decisions API ${String(status)}: bad [key] [bytes]`);
      expect(JSON.stringify(error instanceof JevApiError ? (error.error ?? "") : "")).not.toContain(
        "QUJD",
      );
    }
  });

  it.each([
    ["JSON-escaped slashes", "ab\\/cd+".repeat(30)],
    ["base64url", "ab-cd_ef".repeat(30)],
    ["MIME lines of 76 characters", `${"QUJDRA==".repeat(9).slice(0, 76)}\r\n`.repeat(3) + "QUJD"],
    ["JSON-escaped line breaks", `${"QUJD".repeat(19)}\\n`.repeat(3) + "QUJD"],
  ])("%s are scrubbed", async (_, echoed) => {
    const error = await refusing(422, `echo ${echoed} end`);

    expect(error.message).toBe("Decisions API 422: echo [bytes] end");
  });

  it("an ordinary sentence of the provider is left as it is", async () => {
    const sentence =
      "the request has too many questions for this model, try fewer questions or another model please";

    const error = await refusing(400, JSON.stringify({ error: { message: sentence } }));

    expect(error.message).toBe(`Decisions API 400: ${sentence}`);
  });

  it("every header value of the connection is scrubbed, not only the key", async () => {
    const error = await refusing(500, "denied for tenant-secret-777 and Bearer xyz-1234", {
      "X-Tenant": "tenant-secret-777",
      "X-Auth": "xyz-1234",
    });

    expect(error.message).toBe("Decisions API 500: denied for [key] and Bearer [key]");
  });
});
