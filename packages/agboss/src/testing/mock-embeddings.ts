import { createHash } from "node:crypto";
import { ConfigError } from "../core/error-families/config-errors.js";
import { provide, type ValueProvider } from "../components/injection.js";
import { Embeddings, type EmbedOptions, type EmbeddedBatch } from "../components/embeddings.js";
import type { EmbeddingTask } from "../models/handler.js";
import { usd } from "../units/index.js";
import { TestSetupError } from "./errors.js";

/**
 * `$0` embeddings for tests (#1519): `services: [mockEmbeddings(model, deterministicHashVector(8))]` in
 * `testUnit` or `testWith` binds `Embeddings` to vectors made in process — no provider, no network, no
 * spend. A model with no mock fails the call (`TestSetupError`): a test never reaches a real model unseen.
 */

/** What a mock is told of the text it embeds. */
export interface MockEmbeddingCall {
  /** The model asked for. */
  readonly model: string;
  /** What the text is for, when the call said. */
  readonly taskType?: EmbeddingTask | undefined;
  /** The length asked, when the call asked one. */
  readonly dimensions?: number | undefined;
}

/** A text's vector, as a test makes it. */
export type EmbeddingFunction = (
  text: string,
  call: MockEmbeddingCall,
) => readonly number[] | Float32Array;

/**
 * A unit vector of `dimensions` numbers that depends on the text alone (SHA-256 of it, stretched): equal texts
 * give equal vectors (cosine 1), other texts unrelated ones — deterministic on every machine and run.
 */
export function deterministicHashVector(dimensions: number): EmbeddingFunction {
  if (!Number.isInteger(dimensions) || dimensions <= 0)
    throw new TestSetupError({
      message: `deterministicHashVector: dimensions is not a whole number from 1`,
    });
  return (text) => {
    const values: number[] = [];
    for (let block = 0; values.length < dimensions; block += 1) {
      const digest = createHash("sha256")
        .update(`${String(block)}:${text}`)
        .digest();
      for (let at = 0; at + 4 <= digest.length && values.length < dimensions; at += 4)
        values.push(digest.readInt32BE(at) / 2 ** 31);
    }
    const norm = Math.hypot(...values) || 1;
    return values.map((value) => value / norm);
  };
}

/** One `embed` call the mock answered: the model, the texts and the options it was given. */
export interface MockEmbeddingRecord extends MockEmbeddingCall {
  /** The texts of the call, in order. */
  readonly texts: readonly string[];
}

/** The `Embeddings` a test binds: vectors from its functions, nothing spent; `calls` lists what it was asked. */
export class MockEmbeddings extends Embeddings {
  /** Every call it answered, in order. */
  readonly calls: MockEmbeddingRecord[] = [];

  constructor(private readonly models: ReadonlyMap<string, EmbeddingFunction>) {
    super();
  }

  /** The vectors of its function for `model`; a model with no mock is a `TestSetupError`. */
  embed(
    model: string,
    texts: readonly string[],
    options: EmbedOptions = {},
  ): Promise<EmbeddedBatch> {
    const make = this.models.get(model);
    if (make === undefined)
      return Promise.reject(
        new TestSetupError({
          message: `mockEmbeddings: no mock for the model "${model}" (mocked: ${[...this.models.keys()].join(", ")})`,
        }),
      );
    const call = { model, taskType: options.taskType, dimensions: options.dimensions };
    this.calls.push({ ...call, texts: [...texts] });
    try {
      const vectors = texts.map((text, index) => vectorOf(make(text, call), options, index));
      return Promise.resolve({ vectors, tokens: 0, costUsd: usd(0), usage: [] });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/** A mock's vector, checked as a provider's answer is: the length asked, when one was. */
function vectorOf(
  made: readonly number[] | Float32Array,
  options: EmbedOptions,
  index: number,
): Float32Array {
  const vector = Float32Array.from(made);
  if (options.dimensions !== undefined && vector.length !== options.dimensions)
    throw new ConfigError.ModelProvider({
      message: `mockEmbeddings: a vector of ${String(vector.length)} dimensions for text ${String(index)} where ${String(options.dimensions)} were asked`,
    });
  return vector;
}

/**
 * `Embeddings` bound to `$0` vectors: `mockEmbeddings("text-embedding-3-small", deterministicHashVector(1536))`,
 * or several models at once — `mockEmbeddings({ "a": fnA, "b": fnB })`. Put it in `services`.
 */
export function mockEmbeddings(model: string, make: EmbeddingFunction): ValueProvider<Embeddings>;
/** `Embeddings` bound to `$0` vectors of several models, each by its own function. */
export function mockEmbeddings(
  models: Readonly<Record<string, EmbeddingFunction>>,
): ValueProvider<Embeddings>;
export function mockEmbeddings(
  modelOrModels: string | Readonly<Record<string, EmbeddingFunction>>,
  make?: EmbeddingFunction,
): ValueProvider<Embeddings> {
  const models =
    typeof modelOrModels === "string"
      ? new Map(make === undefined ? [] : [[modelOrModels, make]])
      : new Map(Object.entries(modelOrModels));
  if (models.size === 0)
    throw new TestSetupError({ message: "mockEmbeddings: name a model and its vectors" });
  return provide(Embeddings, new MockEmbeddings(models));
}
