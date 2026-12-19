import { Decision, type DecisionPart, type DecisionState } from "../llm/decisions.js";
import type { FilePiece } from "./file-pieces.js";

/**
 * Files in a decision model's state (#899 §8, #1703): a text piece as a text, an image, an audio
 * clip, a video and a file as the part of its own wire shape. No media type is refused here: the
 * provider decides what a model takes. Under a PII policy the reading of the call refuses what
 * cannot be masked (`JudgeReading`).
 */

/** What a state is before the pieces follow it: a text, a JSON object as its text, the parts a list has. */
function leadOf(state: DecisionState): readonly DecisionPart[] {
  if (typeof state === "string") return [state];
  return isParts(state) ? state : [JSON.stringify(state)];
}

const isParts = (state: DecisionState): state is readonly DecisionPart[] => Array.isArray(state);

/** One piece as a part of the state. */
function partOf(piece: FilePiece): DecisionPart {
  if (piece.kind === "text") return piece.text;
  const dataUrl = `data:${piece.mediaType};base64,${piece.data}`;
  if (piece.kind === "image") return Decision.image(dataUrl);
  if (piece.kind === "audio") return Decision.audio(dataUrl);
  if (piece.kind === "video") return Decision.video(dataUrl);
  return Decision.file(dataUrl, piece.filename ?? "file");
}

/** The state with the pieces after it; the state itself when there are none (byte-identical requests). */
export function decisionStateWith(
  state: DecisionState,
  pieces: readonly FilePiece[],
): DecisionState {
  if (pieces.length === 0) return state;
  return [...leadOf(state), ...pieces.map(partOf)];
}

/**
 * The payloads of the media pieces as the parts carry them (an audio's raw base64, any other's data
 * URL): what a file view already let through, so a reading under PII policies passes exactly these.
 */
export function mediaPayloadsOf(pieces: readonly FilePiece[]): ReadonlySet<string> {
  const payloads = pieces.flatMap((piece) => {
    if (piece.kind === "text") return [];
    return [piece.kind === "audio" ? piece.data : `data:${piece.mediaType};base64,${piece.data}`];
  });
  return new Set(payloads);
}
