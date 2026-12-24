import { generateKeyPairSync } from "node:crypto";
import type { FrameSpec } from "../../src/flow/context/frame.js";
import { rememberContextMeshSettings } from "../../src/mesh/mesh-settings.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { testFrame } from "./frame.js";
import { MESH_DEFAULTS } from "./mesh-settings.js";

const { privateKey } = generateKeyPairSync("ed25519");

/** A step of an application that signs what it sends, while `signing.isOn`. */
export function signedStep(signing: { readonly isOn: boolean } = { isOn: true }): FrameSpec {
  const frame = testFrame();
  const keys = {
    peers: new Map(),
    get signingKey() {
      return signing.isOn ? privateKey : undefined;
    },
  };
  rememberContextMeshSettings(frame.execution.tenant.application, {
    ...MESH_DEFAULTS,
    ...{ application: "a", keys, clock: new VirtualClock() },
  } as never);
  return frame;
}
