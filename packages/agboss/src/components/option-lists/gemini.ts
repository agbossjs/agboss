/** The keys of the Gemini driver factories' options (#1518): each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  GeminiDriverOptions,
  VertexGeminiDriverOptions,
} from "../../models/gemini/gemini-drivers.js";
import { optionKeys } from "../option-keys.js";

export const GEMINI_DRIVER_KEYS = optionKeys<GeminiDriverOptions>()([
  "apiKey",
  "baseUrl",
  "headers",
]);

export const VERTEX_GEMINI_DRIVER_KEYS = optionKeys<VertexGeminiDriverOptions>()([
  "project",
  "location",
  "auth",
  "credentials",
  "tokenUrl",
  "headers",
]);
