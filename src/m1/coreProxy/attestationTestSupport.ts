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
 * Runs the full verifier with a synthetic fixture pin. Production callers use
 * `verifyAttestationResponse`, which requires a signed release policy.
 */
export async function verifyAttestationResponseWithTestPin(
  bodyText: string,
  options: AttestationVerifyOptions,
  pinnedArtifacts: NitroPinnedArtifacts
): Promise<VerifiedAttestation> {
  return verifyAttestationResponseWithInjectedPinForTests(bodyText, options, pinnedArtifacts);
}
