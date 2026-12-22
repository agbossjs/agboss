import { DecisionError } from "../core/error-families/decision-errors.js";
import type { FeatureHashes } from "./features/feature-hash.js";
import {
  decisionAudio,
  decisionFile,
  decisionVideo,
  type DecisionAudio,
  type DecisionFile,
  type DecisionVideo,
} from "./decision-media.js";

/** How closely a decision model looks at an image (`Auto` when omitted, #269). */
export enum ImageDetail {
  Auto = "auto",
  Low = "low",
  High = "high",
}

/** An image in a decision's state: a data URL, sent as a top-level part. */
export interface DecisionImage {
  readonly type: "image_url";
  readonly image_url: { readonly url: string; readonly detail?: ImageDetail };
}

/** One part of a decision's state: a text, an image, an audio clip, a video or a file. */
export type DecisionPart = string | DecisionImage | DecisionAudio | DecisionVideo | DecisionFile;

/** What a decision is made about: a text, a JSON object, or text and media parts. */
export type DecisionState = string | Readonly<Record<string, unknown>> | readonly DecisionPart[];

/** Pick one option; each option's description (or `null`) tells the model what it means. */
export interface ChoiceQuestion<O extends string = string> {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<O, string | null>>;
}

/** Yes or no: the answer is the probability of yes. */
export interface BooleanQuestion {
  readonly type: "boolean";
  readonly instructions: string;
  readonly criteria?: { readonly true: string; readonly false: string };
}

/** A level on a scale, lowest first: the answer is the level's index. */
export interface ScoreQuestion {
  readonly type: "score";
  readonly instructions: string;
  readonly criteria: readonly string[];
}

export type DecisionQuestion = ChoiceQuestion | BooleanQuestion | ScoreQuestion;

/** Questions of one decision by id. */
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

export interface ChoiceAnswer<O extends string = string> {
  readonly type: "choice";
  readonly choice: O;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

/** The answer to a yes/no question. */
export interface BooleanAnswer {
  readonly type: "boolean";
  /** The probability of yes, 0…1. */
  readonly probability: number;
}

/** Which rule gave a score answer's `level`: the argmax of the provider's level probabilities, or the rounded score. */
export type LevelBy = "probabilities" | "rounded";

export interface ScoreAnswer {
  readonly type: "score";
  /** The provider's expected level, a finite number in [0, levels - 1]: fractional (1.73) when the model says so. */
  readonly score: number;
  /** The level the answer lands on, 0 = the lowest: the argmax of `probabilities`, else `score` rounded; a tie is the lower level. */
  readonly level: number;
  /** Which rule gave `level`. */
  readonly levelBy: LevelBy;
  /** By level index (`"0"`, `"1"`, …). */
  readonly probabilities: Readonly<Record<string, number>>;
  /** Each level index's text. */
  readonly legend: Readonly<Record<string, string>>;
  readonly confidence: number;
}

export type DecisionAnswer = ChoiceAnswer | BooleanAnswer | ScoreAnswer;

/** The answer a question gets: a choice among its options, the probability of yes, or a level. */
export type AnswerOf<Q> =
  Q extends ChoiceQuestion<infer O>
    ? ChoiceAnswer<O>
    : Q extends BooleanQuestion
      ? BooleanAnswer
      : Q extends ScoreQuestion
        ? ScoreAnswer
        : never;

/** Every question's answer, by the question's id. */
export type AnswersOf<Q extends DecisionQuestions> = { readonly [K in keyof Q]: AnswerOf<Q[K]> };

/** One `decide` call: the state and the questions about it. */
export interface DecisionRequest<Q extends DecisionQuestions = DecisionQuestions> {
  readonly state: DecisionState;
  readonly questions: Q;
  /** Not with `questions`: a decision takes one of the two (#1703). */
  readonly features?: undefined;
  /** Set when the questions are a feature set's (#1703): which set, and each feature's version, kept with its answer. */
  readonly featureSet?: {
    readonly name: string | undefined;
    readonly hash: string;
    readonly origin: string;
    readonly hashes: FeatureHashes;
  };
}

const IMAGE_DATA_URL = /^data:image\/[^;,\s]+;base64,[A-Za-z0-9+/]+={0,2}$/u;

/**
 * Builders of decision questions (`ctx.model.decide({ state, questions })`) and media parts of a
 * state (image, audio, video, file: data URLs only); the answers are typed from them. The framework
 * limits no count, size, duration or format: the provider decides and says so as a `DecisionError`.
 */
export const Decision = {
  choice<const C extends Readonly<Record<string, string | null>>>(
    instructions: string,
    criteria: C,
  ): ChoiceQuestion<keyof C & string> {
    if (Object.keys(criteria).length < 2) {
      throw new DecisionError.InvalidRequest({
        message: `Decision.choice("${instructions}"): needs at least 2 options`,
      });
    }
    return { type: "choice", instructions, criteria };
  },

  boolean(
    instructions: string,
    criteria?: { readonly true: string; readonly false: string },
  ): BooleanQuestion {
    return criteria === undefined
      ? { type: "boolean", instructions }
      : { type: "boolean", instructions, criteria };
  },

  score(instructions: string, levels: readonly string[]): ScoreQuestion {
    if (levels.length < 2) {
      throw new DecisionError.InvalidRequest({
        message: `Decision.score("${instructions}"): needs at least 2 levels`,
      });
    }
    return { type: "score", instructions, criteria: [...levels] };
  },

  image(dataUrl: string, detail?: ImageDetail): DecisionImage {
    if (!IMAGE_DATA_URL.test(dataUrl)) {
      throw new DecisionError.InvalidRequest({
        message: "Decision.image: only base64 data URLs of images (data:image/png;base64,…)",
      });
    }
    return {
      type: "image_url",
      image_url: detail === undefined ? { url: dataUrl } : { url: dataUrl, detail },
    };
  },

  audio(dataUrl: string): DecisionAudio {
    return decisionAudio(dataUrl);
  },

  video(dataUrl: string): DecisionVideo {
    return decisionVideo(dataUrl);
  },

  file(dataUrl: string, filename: string): DecisionFile {
    return decisionFile(dataUrl, filename);
  },
} as const;

/** The structural check made before the call: a decision asks something. Limits are the provider's. */
export function checkDecisionRequest(request: DecisionRequest): void {
  if (Object.keys(request.questions).length === 0)
    throw new DecisionError.InvalidRequest({ message: "a decision needs at least one question" });
}
