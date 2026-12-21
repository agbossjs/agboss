/**
 * #1703 AC5 — a decision with an image, an audio clip, a video and a PDF in its state on
 * `google/gemini-decision-2`, over OpenRouter's Decisions API, each in its wire shape and no
 * question count, size or format limited by the framework. Real models: only `make smoke`, skipped
 * without a key, never in CI. The fixtures are a few KB.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Decision } from "../../src/index.js";
import { createModelGateway } from "../../src/llm/gateway.js";
import { createJevClient } from "../../src/llm/jev-client.js";
import { OPENROUTER_API_URL } from "../../src/models/model-drivers.js";
import { fakeChatFactory } from "../helpers.js";

const MODEL = process.env.AGBOSS_SMOKE_DECISION_MODEL ?? "google/gemini-decision-2";
const KEY = process.env.OPEN_ROUTER_KEY ?? process.env.OPENROUTER_API_KEY;

/** A 1x1 red pixel. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

/** A one-page PDF that says "AGBoss decision media" (about 600 bytes), built here. */
function pdf(): string {
  const stream = "BT /F1 18 Tf 20 100 Td (AGBoss decision media) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(body, "latin1").toString("base64");
}

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url)).toString("base64");

function gateway() {
  const jevClient = createJevClient({ apiKey: KEY, baseUrl: OPENROUTER_API_URL });
  return createModelGateway({ chatModel: fakeChatFactory({}), jevClient });
}

describe.skipIf(KEY === undefined)(`smoke: decision media on ${MODEL}`, () => {
  it("an image, an audio, a video and a PDF in one state are read, and every question is answered", async () => {
    const outcome = await gateway().decide({
      caller: "decision:smoke",
      model: MODEL,
      request: {
        state: [
          "A picture, a 1.5 s tone, a 1.5 s red clip and a one-page PDF follow.",
          Decision.image(`data:image/png;base64,${PNG}`),
          Decision.audio(`data:audio/wav;base64,${fixture("decision-tone.wav")}`),
          Decision.video(`data:video/mp4;base64,${fixture("decision-clip.mp4")}`),
          Decision.file(`data:application/pdf;base64,${pdf()}`, "decision.pdf"),
        ],
        questions: {
          picture: Decision.boolean("The picture is mostly red"),
          clip: Decision.boolean("The video is mostly red"),
          tone: Decision.boolean("The audio is a steady tone, not speech"),
          document: Decision.boolean("The PDF mentions AGBoss"),
          kind: Decision.choice("What is the PDF about", { media: null, invoices: null }),
        },
      },
    });

    expect(Object.keys(outcome.answers).sort()).toEqual([
      "clip",
      "document",
      "kind",
      "picture",
      "tone",
    ]);
    expect(outcome.usage.costUsd).toBeGreaterThanOrEqual(0);
  });

  it("300 questions over one text go in one call: no count is limited by the language", async () => {
    const questions = Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [
        `q${String(index)}`,
        Decision.boolean(`The text mentions the number ${String(index)}`),
      ]),
    );

    const outcome = await gateway().decide({
      caller: "decision:smoke",
      model: MODEL,
      request: { state: "The numbers 3, 42 and 250 are mentioned here.", questions },
    });

    expect(Object.keys(outcome.answers)).toHaveLength(300);
  });
});
