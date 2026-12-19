import { DecisionError } from "../core/error-families/decision-errors.js";

/**
 * Media in a decision's state under PII policies (#1703). PII reads text, never bytes: an audio, a
 * video, a file or an image of a kind the framework does not exempt cannot be masked. Fail closed:
 * such a part goes to a model only where a file view already let its bytes through (`allowed`, the
 * payloads of the pieces of those files); any other is refused before the call.
 */

/** The image kinds PII exempts since #708: png, jpeg and webp. */
export const isExemptImageType = (mediaType: string): boolean =>
  ["image/png", "image/jpeg", "image/webp"].includes(mediaType);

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

/** The values an image part's `detail` may have (the providers' own): any other is no shape the guard knows (#1707). */
const IMAGE_DETAILS: ReadonlySet<unknown> = new Set(["auto", "low", "high"]);

/** Whether an image body's `detail` is absent or one of the providers' values. */
const isKnownDetail = (body: Plain): boolean =>
  !("detail" in body) || IMAGE_DETAILS.has(body.detail);

/** A decision's image part (`{ type: "image_url", image_url: { url, detail? } }`) holding only png, jpeg or webp data. */
export function isImagePart(value: unknown): boolean {
  if (!isRecord(value) || value.type !== "image_url" || !isRecord(value.image_url)) return false;
  const { url, ...rest } = value.image_url;
  const isOnlyDetail = Object.keys(rest).every((key) => key === "detail");
  return (
    typeof url === "string" &&
    IMAGE_DATA_URL.test(url) &&
    isOnlyDetail &&
    isKnownDetail(value.image_url) &&
    Object.keys(value).length === 2
  );
}

/** What a value is for the guard: no media part, a media part of the one wire shape, or a media-typed part of any other. */
type Inspected =
  | { readonly kind: "none" }
  | {
      readonly kind: "media";
      readonly payload: string;
      readonly mediaType: string;
      readonly type: string;
    }
  | { readonly kind: "unrecognised"; readonly mediaType: string };

const NONE: Inspected = { kind: "none" };

/** The keys of `value`, sorted: a shape is exactly these keys, no others. */
const keysOf = (value: Plain): string => Object.keys(value).sort().join(",");

const isDataUrl = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("data:");

/** The exact wire shape of each media part: its body's keys, and the field that holds its bytes. */
const SHAPES: Readonly<
  Record<string, { readonly keys: readonly string[]; readonly bytes: string }>
> = {
  image_url: { keys: ["detail,url", "url"], bytes: "url" },
  input_audio: { keys: ["data,format"], bytes: "data" },
  video_url: { keys: ["url"], bytes: "url" },
  file: { keys: ["file_data,filename"], bytes: "file_data" },
};

/** Whether a body holds what its part's wire shape needs besides its keys: the bytes as a data URL (an audio's raw base64), a name, a detail. */
function hasWireValues(type: string, body: Plain, bytes: unknown): boolean {
  if (type === "input_audio") return typeof bytes === "string" && typeof body.format === "string";
  if (!isDataUrl(bytes)) return false;
  if (type === "file") return typeof body.filename === "string";
  return type !== "image_url" || isKnownDetail(body);
}

/** The wire shape of a part typed `type`, when its keys and its body's keys are exactly the framework's. */
function wireBodyOf(value: Plain, type: string): Plain | undefined {
  const shape = SHAPES[type];
  const body = value[type];
  if (shape === undefined || !isRecord(body)) return undefined;
  const isKeyed =
    keysOf(value) === [type, "type"].sort().join(",") && shape.keys.includes(keysOf(body));
  return isKeyed && hasWireValues(type, body, body[shape.bytes]) ? body : undefined;
}

/**
 * A part by its wire shape. A part typed as media whose shape is not exactly the one the framework sends
 * (an address, a `file_id`, an extra key) is `unrecognised`: the guard cannot say what it carries, so it is
 * never passed (fail closed).
 */
function inspect(value: unknown): Inspected {
  if (!isRecord(value) || !MEDIA_TYPES.has(value.type)) return NONE;
  const type = String(value.type);
  const body = wireBodyOf(value, type);
  const shape = SHAPES[type];
  if (body === undefined || shape === undefined)
    return { kind: "unrecognised", mediaType: `${type} (unrecognised shape)` };
  const bytes = String(body[shape.bytes]);
  const mediaType =
    type === "input_audio"
      ? `audio/${String(body.format)}`
      : (/^data:([^;,]+)/u.exec(bytes)?.[1] ?? "unknown");
  return { kind: "media", payload: bytes, mediaType, type };
}

/** Whether `value` is a media part of the wire shape: after `assertMaskable` passed, one that goes on as it is. */
export const isMediaPart = (value: unknown): boolean => inspect(value).kind === "media";

/** The first media part in `value`, at any depth, that is neither an exempt image nor allowed (or whose shape is unrecognised). */
function unmaskableIn(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (isImagePart(value)) return undefined;
  const found = inspect(value);
  if (found.kind === "unrecognised") return found.mediaType;
  if (found.kind === "media") return allowed.has(found.payload) ? undefined : found.mediaType;
  if (typeof value !== "object" || value === null) return undefined;
  for (const item of Object.values(value)) {
    const inner = unmaskableIn(item, allowed);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/** The media types of the parts `allowed` let through unmasked, one per part (the exempt images are not counted). */
export function sentMediaTypesIn(value: unknown, allowed: ReadonlySet<string>): string[] {
  if (isImagePart(value)) return [];
  const found = inspect(value);
  if (found.kind === "media") return allowed.has(found.payload) ? [found.mediaType] : [];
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
