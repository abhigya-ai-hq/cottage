/**
 * Test-only attestation helpers. Not exported from the coreProxy index and
 * disabled unless NODE_ENV=test and COTTAGE_ATTESTATION_TEST_PIN=1 are set.
 */
import {
  verifyAttestationResponseWithInjectedPinForTests,
  type AttestationVerifyOptions
} from "./attestation";
import type { NitroPinnedArtifacts } from "./nitro";
import type { VerifiedAttestation } from "./types";

/**
 * Runs the full verifier with a synthetic signed pin. Production callers use
 * `verifyAttestationResponse` and can only use the build-time embedded pin.
 */
export async function verifyAttestationResponseWithTestPin(
  bodyText: string,
  options: AttestationVerifyOptions,
  pinnedArtifacts: NitroPinnedArtifacts
): Promise<VerifiedAttestation> {
  return verifyAttestationResponseWithInjectedPinForTests(bodyText, options, pinnedArtifacts);
}
