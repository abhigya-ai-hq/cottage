/** Report shapes shared with the existing trust UI and pin store. */

export type MeasurementJSON = {
  readonly platform: string;
  readonly launch?: string;
  readonly mrtd?: string;
  readonly rtmr0?: string;
  readonly rtmr1?: string;
  readonly rtmr2?: string;
  readonly rtmr3?: string;
  readonly pcr0?: string;
  readonly pcr1?: string;
  readonly pcr2?: string;
  readonly measurement?: string;
  readonly [key: string]: unknown;
};

export type CryptoMaterialJSON = {
  readonly id: string;
  readonly format: string;
  readonly data: string;
};

export type VerificationStepJSON = {
  readonly layer: string;
  readonly status: string;
  readonly message?: string;
};

export type ReleaseIdentity = {
  readonly origin: string;
  readonly sequence: string;
  readonly release_id: string;
  readonly key_id: string;
  readonly root_id: string;
  readonly policy_sha256: string;
};

export type ReleaseLegacyMatch = {
  readonly digest: string;
  readonly encoding: "browser" | "native";
  readonly release_id: string;
};

export type VerificationFactsJSON = {
  readonly config_repo?: string;
  readonly code_digest?: string;
  readonly code_tag?: string;
  readonly code_measurement?: MeasurementJSON;
  readonly enclave_measurement?: MeasurementJSON;
  readonly runtime?: {
    readonly repo?: string;
    readonly name?: string;
    readonly tag?: string;
    readonly [key: string]: unknown;
  };
  readonly platform?: {
    readonly repo?: string;
    readonly name?: string;
    readonly tag?: string;
    readonly [key: string]: unknown;
  };
  readonly crypto_material?: readonly CryptoMaterialJSON[];
  readonly freshness_expires_at?: string;
  readonly release?: ReleaseIdentity;
  readonly release_error?: string;
  readonly [key: string]: unknown;
};

export type VerificationReportJSON = {
  readonly schema_version?: number;
  readonly steps: readonly VerificationStepJSON[];
  readonly verified_facts?: VerificationFactsJSON;
  readonly partial_facts?: {
    readonly expected?: VerificationFactsJSON;
    readonly measured?: { readonly cpu_measurement?: MeasurementJSON };
  };
  readonly metadata: {
    readonly verified_at: string;
    readonly host?: string;
    readonly verifier?: { readonly name: string; readonly version: string };
  };
};

export type CoreReportMetadata = {
  readonly verifiedAt: string;
  readonly host: string;
  readonly verifier?: { readonly name: string; readonly version: string };
};

/** The verified-attestation report the connection and trust UI read. */
export interface VerificationReport {
  readonly metadata: CoreReportMetadata;
  toJSON(): VerificationReportJSON;
}

/** A verified attestation response, ready to establish one HPKE session. */
export type VerifiedAttestation = {
  readonly mode: "dev" | "nitro";
  readonly sessionId: Uint8Array;
  readonly sessionPublicKey: Uint8Array;
  readonly expiresAt: number;
  readonly documentExpiresAt: number;
  readonly measurement: string;
  readonly pcr0?: string;
  readonly pcr1?: string;
  readonly pcr2?: string;
  readonly release?: ReleaseIdentity;
  readonly report: VerificationReport;
};
