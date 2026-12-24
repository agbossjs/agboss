/** The keys of the authenticators an application serves HTTP with: each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type { ControlPlaneAuthenticatorOptions } from "../../http/control-plane/authenticator.decorator.js";
import type { HttpAuthenticatorOptions } from "../../http/http-authenticator.js";
import { optionKeys } from "../option-keys.js";

export const HTTP_AUTHENTICATOR_KEYS = optionKeys<HttpAuthenticatorOptions>()([
  "name",
  "description",
  "schemes",
  "deps",
]);

export const CONTROL_PLANE_AUTHENTICATOR_KEYS = optionKeys<ControlPlaneAuthenticatorOptions>()([
  "name",
  "description",
  "deps",
]);
