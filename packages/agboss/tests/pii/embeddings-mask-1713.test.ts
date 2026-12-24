/**
 * #1713 — what `Embeddings.embed` sends reads through the PII policies of the work it runs in (an agent's
 * tool, an action), and, outside any execution, the application's own: every value its kind's placeholder
 * (`<email>`), never a run's token, so the same text masks to the same input in every run and on every
 * instance. A detector that fails or times out, or a block rule, refuses the call: nothing is sent unmasked.
 */
import { describe, expect, it } from "vitest";
import { LiveEmbeddings, type EmbeddingService } from "../../src/components/embeddings.js";
import { withEmbeddingSpend } from "../../src/components/rag-retrieval.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { PiiAction, PiiKind } from "../../src/index.js";
import { modelReadingMaskOf, withModelReading } from "../../src/pii/model-boundary.js";
import type { PiiMatch, PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet, type MaskedSearch } from "../../src/pii/policy-set.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import { usageRecord } from "../helpers.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import {
  OpenAiEmbeddingsProvider,
  inStepFrame,
  openAiAnswer,
  serviceOver,
} from "../models/embeddings/embeddings.fixture.js";

const EMAIL = "alice@example.com";
const MODEL = "text-embedding-3-small";

type Finder = (text: string) => readonly PiiMatch[] | Promise<readonly PiiMatch[]>;

/** Every place `value` is in `text`. */
const finderOf =
  (value: string): Finder =>
  (text) => {
    const ranges: PiiMatch[] = [];
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1))
      ranges.push({ start: at, end: at + value.length });
    return ranges;
  };

/** One project detector (`email-pii-policy`, tokenizing what `find` finds) under `key`. */
function setOf(
  find: Finder,
  options: {
    readonly key?: string;
    readonly clock?: VirtualClock;
  } = {},
): PiiPolicySet {
  const meta: PiiPolicyMeta = {
    name: "email-pii-policy",
    action: PiiAction.tokenize(),
    deps: [],
    timeout: seconds(3),
  };
  const key = options.key ?? "k";
  const clock = options.clock ?? new VirtualClock();
  return new PiiPolicySet(
    [runtimePolicyOf({ meta, instance: { findMatches: find }, key, clock })],
    key,
  );
}

/** A provider that answers one vector per text and keeps every request's texts. */
function server() {
  const sent: (readonly string[])[] = [];
  const fetch = (_url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly input?: readonly string[];
    };
    const input = body.input ?? [];
    sent.push(input);
    return Promise.resolve(
      openAiAnswer(
        input.map((text) => [text.length]),
        input.length,
      ),
    );
  };
  return { fetch, sent };
}

/** `texts` embedded in a step's frame under `set`'s reading (`known`: the run's tokens so far). */
async function embedUnder(
  service: EmbeddingService,
  set: PiiPolicySet | undefined,
  texts: readonly string[],
  known: Readonly<Record<string, string>> = {},
) {
  const embeddings = new LiveEmbeddings("tool:index-note-tool", service);
  return inStepFrame(() =>
    withModelReading(modelReadingMaskOf(set, known), () => embeddings.embed(MODEL, texts)),
  );
}

describe("#1713 AC1: an embedding reads through the agent's policies, as placeholders", () => {
  it("#1713 the value is its kind's placeholder in what is sent — never the value, never a run's token", async () => {
    const { fetch, sent } = server();

    await embedUnder(serviceOver([OpenAiEmbeddingsProvider], fetch), setOf(finderOf(EMAIL)), [
      `write to ${EMAIL}`,
      "nothing here",
    ]);

    expect(sent).toStrictEqual([["write to <email>", "nothing here"]]);
  });

  it("#1713 the same text masks to the same input in two runs with other keys and other tokens held", async () => {
    const { fetch, sent } = server();
    const service = serviceOver([OpenAiEmbeddingsProvider], fetch);

    await embedUnder(service, setOf(finderOf(EMAIL), { key: "run-1" }), [`hi ${EMAIL}`]);
    await embedUnder(service, setOf(finderOf(EMAIL), { key: "run-2" }), [`hi ${EMAIL}`], {
      "<email:abcdef>": "bob@example.com",
    });

    expect(sent).toStrictEqual([[`hi <email>`], [`hi <email>`]]);
  });

  it("#1713 a masking that costs (a model detector) is the step's, as the embedding is", async () => {
    const { fetch } = server();
    const detection = { ...usageRecord("pii:email-pii-policy", 0.125), ...ZERO_USAGE };
    // a set whose every text costs a detection: the embedding's step is charged it before the embedding
    class CostingSet extends PiiPolicySet {
      override mask(text: string): Promise<MaskedSearch> {
        return Promise.resolve({
          masked: { text: text.replace(EMAIL, "<email>"), tokens: {}, blocked: [] },
          usage: [detection],
        } as never);
      }
    }
    const set = new CostingSet(setOf(finderOf(EMAIL)).policies, "k");

    const run = await embedUnder(serviceOver([OpenAiEmbeddingsProvider], fetch), set, [EMAIL]);

    expect(run.usage.map((record) => record.caller)).toStrictEqual([
      "pii:email-pii-policy",
      "embeddings:tool:index-note-tool",
    ]);
  });
});

describe("#1713 AC1: fail closed — nothing is embedded unmasked", () => {
  it("#1713 a detector that never answers refuses after its timeout; the provider is never asked", async () => {
    const { fetch, sent } = server();
    const clock = new VirtualClock();
    const stuck: Finder = () => new Promise<readonly PiiMatch[]>(() => undefined);
    const outcome = embedUnder(
      serviceOver([OpenAiEmbeddingsProvider], fetch),
      setOf(stuck, { clock }),
      [EMAIL],
    ).then(
      () => "sent",
      (error: unknown) => error,
    );

    await clock.advance(seconds(3));

    expect(await outcome).toMatchObject({ kind: "detection-failed" });
    expect(sent).toStrictEqual([]);
  });

  it("#1713 a detector that throws refuses with an error that names its policy, not with its own; the provider is never asked", async () => {
    const { fetch, sent } = server();
    const failing: Finder = () => Promise.reject(new Error("detector down"));

    await expect(
      embedUnder(serviceOver([OpenAiEmbeddingsProvider], fetch), setOf(failing), [EMAIL]),
    ).rejects.toThrow("the PII policy failed");
    expect(sent).toStrictEqual([]);
  });

  it("#1713 a block rule refuses with PiiError.Refused; the provider is never asked", async () => {
    const { fetch, sent } = server();
    const meta: PiiPolicyMeta = {
      name: "block-pii-policy",
      rules: [PiiKind.Email.block()],
      deps: [],
    };
    const policy = runtimePolicyOf({ meta, instance: {}, key: "k", clock: new VirtualClock() });
    const blocking = new PiiPolicySet([policy], "k");

    const error = await embedUnder(serviceOver([OpenAiEmbeddingsProvider], fetch), blocking, [
      `write to ${EMAIL}`,
    ]).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PiiError.Refused);
    expect(sent).toStrictEqual([]);
  });
});

describe("#1713: without policies, and outside any execution", () => {
  it("#1713 no reading (no policies): the texts go as given", async () => {
    const { fetch, sent } = server();

    await embedUnder(serviceOver([OpenAiEmbeddingsProvider], fetch), undefined, [EMAIL]);

    expect(sent).toStrictEqual([[EMAIL]]);
  });

  it("#1713 outside any execution (a @Rag index): the application's own policies mask", async () => {
    const { fetch, sent } = server();
    const service = {
      ...serviceOver([OpenAiEmbeddingsProvider], fetch),
      outsidePolicies: () => setOf(finderOf(EMAIL)),
    };
    const embeddings = new LiveEmbeddings("docs-rag", service);
    const index = withEmbeddingSpend(async () => {
      await embeddings.embedDocuments(MODEL, [`owner ${EMAIL}`]);
      return { results: [] };
    });

    await index("q", { topK: 1, signal: new AbortController().signal });

    expect(sent).toStrictEqual([["owner <email>"]]);
  });

  it("#1713 inside a step with no reading, the application's policies mask: never none", async () => {
    const { fetch, sent } = server();
    const service = {
      ...serviceOver([OpenAiEmbeddingsProvider], fetch),
      outsidePolicies: () => setOf(finderOf(EMAIL)),
      declaresPolicies: true,
    };
    const embeddings = new LiveEmbeddings("hook", service);

    await inStepFrame(() => embeddings.embed(MODEL, [EMAIL]));

    expect(sent).toStrictEqual([["<email>"]]);
  });

  it("#1713 application policies declared but not known here: the call refuses, nothing sent", async () => {
    const { fetch, sent } = server();
    const service = {
      ...serviceOver([OpenAiEmbeddingsProvider], fetch),
      outsidePolicies: () => undefined,
      declaresPolicies: true,
    };
    const embeddings = new LiveEmbeddings("hook", service);

    const refused = await inStepFrame(() => embeddings.embed(MODEL, [EMAIL])).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(PiiError.DetectionFailed);
    expect(refused).toMatchObject({
      kind: "detection-failed",
      message:
        "the application's PII policies are not known here: the texts are not embedded unmasked",
      usage: [],
    });
    expect(sent).toStrictEqual([]);
  });

  it("#1713 a work read under no policy (an agent that excluded them all) embeds as given, the application's set not taken", async () => {
    const { fetch, sent } = server();
    const service = {
      ...serviceOver([OpenAiEmbeddingsProvider], fetch),
      outsidePolicies: () => setOf(finderOf(EMAIL)),
      declaresPolicies: true,
    };

    await embedUnder(service, undefined, [EMAIL]);

    expect(sent).toStrictEqual([[EMAIL]]);
  });
});
