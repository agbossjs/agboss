import { DecisionError } from "../core/error-families/decision-errors.js";

/**
 * Media in a decision's state under PII policies (#1703). PII reads text, never bytes: an audio, a
 * video, a file or an image of a kind the framework does not exempt cannot be masked. Fail closed:
 * such a part goes to a model only where a file view already let its bytes through (`allowed`, the
 * payloads of the pieces of those files); any other is refused before the call.
 */

/** A whole base64 image data URL, as `Decision.image` makes it, of the three kinds exempt since #708. */
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

/** The part kinds the Decisions API reads media from, each the key of its body. */
const MEDIA_TYPES: ReadonlySet<unknown> = new Set([
  "image_url",
  "input_audio",
  "video_url",
  "file",
]);

type Plain = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Plain =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A decision's image part (`{ type: "image_url", image_url: { url } }`) holding only png, jpeg or webp data. */
export function isImagePart(value: unknown): boolean {
  if (!isRecord(value) || value.type !== "image_url" || !isRecord(value.image_url)) return false;
  const { url, ...rest } = value.image_url;
  const isOnlyDetail = Object.keys(rest).every((key) => key === "detail");
  return (
    typeof url === "string" &&
    IMAGE_DATA_URL.test(url) &&
    isOnlyDetail &&
    Object.keys(value).length === 2
  );
}

/** The body of a media part by its `type`: `{ type: "file", file: { … } }` is `{ … }`. */
function bodyOf(value: unknown): { readonly type: string; readonly body: Plain } | undefined {
  if (!isRecord(value) || !MEDIA_TYPES.has(value.type)) return undefined;
  const type = String(value.type);
  const body = value[type];
  return isRecord(body) ? { type, body } : undefined;
}

/** A media part by its wire shape: the bytes it carries as the wire has them, and its media type as far as it says. */
function mediaOf(
  value: unknown,
): { readonly payload: string; readonly mediaType: string } | undefined {
  const part = bodyOf(value);
  if (part === undefined) return undefined;
  const { type, body } = part;
  if (type === "input_audio")
    return typeof body.data === "string"
      ? { payload: body.data, mediaType: `audio/${String(body.format)}` }
      : undefined;
  const url = type === "file" ? body.file_data : body.url;
  if (typeof url !== "string") return undefined;
  return { payload: url, mediaType: /^data:([^;,]+)/u.exec(url)?.[1] ?? "unknown" };
}

/** Whether `value` is a media part by its wire shape: after `assertMaskable` passed, one that goes on as it is. */
export const isMediaPart = (value: unknown): boolean => mediaOf(value) !== undefined;

/** The first media part in `value`, at any depth, that is neither an exempt image nor allowed. */
function unmaskableIn(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (isImagePart(value)) return undefined;
  const media = mediaOf(value);
  if (media !== undefined) return allowed.has(media.payload) ? undefined : media.mediaType;
  if (typeof value !== "object" || value === null) return undefined;
  for (const item of Object.values(value)) {
    const found = unmaskableIn(item, allowed);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The media types of the parts `allowed` let through unmasked, one per part (the exempt images are not counted). */
export function sentMediaTypesIn(value: unknown, allowed: ReadonlySet<string>): string[] {
  if (isImagePart(value)) return [];
  const media = mediaOf(value);
  if (media !== undefined) return allowed.has(media.payload) ? [media.mediaType] : [];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap((item) => sentMediaTypesIn(item, allowed));
}

/**
 * Refuses a decision's request (plain data) that holds a media part PII cannot mask, unless its
 * payload is in `allowed`: `DecisionError.InvalidRequest`, before any model is asked.
 */
export function assertMaskable(request: unknown, allowed: ReadonlySet<string> = new Set()): void {
  const mediaType = unmaskableIn(request, allowed);
  if (mediaType === undefined) return;
  throw new DecisionError.InvalidRequest({
    message: `a ${mediaType} part in a decision's state under a PII policy: its bytes cannot be masked, so it goes to a model only where the file policy allows it; refused before the call`,
    details: { mediaType },
  });
}
