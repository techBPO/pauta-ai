import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertPilotSignature,
  readPilotSigning,
} from "../apps/desktop/scripts/windows-pilot-signing.mjs";

const thumbprint = "0123456789ABCDEF0123456789ABCDEF01234567";
const timestamp = "https://timestamp.example.test/rfc3161";
const env = { PAUTA_WINDOWS_CERT_THUMBPRINT: thumbprint, PAUTA_WINDOWS_TIMESTAMP_URL: timestamp };

describe("assinatura do instalador do piloto", () => {
  it("configura explicitamente SHA-256 e RFC 3161", () => {
    expect(readPilotSigning(env)).toEqual({
      certificateThumbprint: thumbprint,
      digestAlgorithm: "sha256",
      timestampUrl: timestamp,
      tsp: true,
    });
  });

  it("recusa configuração inválida antes de preparar o build", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 39 }).map((value) => ({ PAUTA_WINDOWS_CERT_THUMBPRINT: value })),
          fc
            .constantFrom("", "file:///test.tsr", "https://user:secret@timestamp.example.test/")
            .map((value) => ({ PAUTA_WINDOWS_TIMESTAMP_URL: value })),
        ),
        (invalid) => {
          expect(() => readPilotSigning({ ...env, ...invalid })).toThrow();
        },
      ),
    );
  });

  it("só aceita uma assinatura Authenticode válida do certificado escolhido e com timestamp", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          { status: "NotSigned" },
          { status: "HashMismatch" },
          { type: "Catalog" },
          { signer: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
          { timestamped: false },
        ),
        (invalid) => {
          const valid = {
            status: "Valid",
            type: "Authenticode",
            signer: thumbprint,
            timestamped: true,
          };
          expect(() => assertPilotSignature(valid, thumbprint)).not.toThrow();
          expect(() => assertPilotSignature({ ...valid, ...invalid }, thumbprint)).toThrow();
        },
      ),
    );
  });
});
