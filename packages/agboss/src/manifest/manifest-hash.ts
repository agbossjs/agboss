import { canonicalDigest, withoutKey } from "../trust/canonical.js";
import type { BuildManifest, BuildManifestBody } from "./manifest-types.js";

/** The manifest without its attestation: signing a manifest never changes its hash. */
export const bodyOf = (manifest: BuildManifest | BuildManifestBody): BuildManifestBody =>
  withoutKey(manifest, "attestation") as BuildManifestBody;

/** The `manifestHash`: the build's `buildId` (decision 51). */
export const manifestHashOf = (manifest: BuildManifest | BuildManifestBody): string =>
  canonicalDigest(bodyOf(manifest));

/** The digest of the file inventory: the compiled code that runs, bound to the manifest. */
export const runtimeArtifactDigestOf = (files: Readonly<Record<string, string>>): string =>
  canonicalDigest(files);
