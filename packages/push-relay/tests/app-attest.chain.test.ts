import { AttestationRejected, verifyAttestation, verifyAttestationAgainstTrustedRoot, type AttestationVerificationInput } from "../src/app-attest";
import { describe, expect, test } from "vitest";
import { base64Url, concatBytes, sha256, utf8 } from "../src/crypto";
import { appAttestAuthority, appAttestKey, attest, authority } from "./fixtures";

const APP_ID = "TEAM123456.com.example.app";

async function attestation() {
  const issuer = await appAttestAuthority();
  const key = await appAttestKey();
  const clientDataHash = await sha256(utf8("client data"));
  const { chain, object } = await attest(issuer, key, APP_ID, clientDataHash);
  const input = (x5c: Uint8Array[] = chain): AttestationVerificationInput => ({
    attestationObject: object(x5c),
    keyId: key.keyId,
    clientDataHash,
    appId: APP_ID,
    environment: "development",
  });
  return { rootPem: issuer.root.certificate.toString("pem"), chain, input, spki: key.spki };
}

describe("App Attest certificate chain", () => {
  test("accepts a chain to the trusted root and returns the leaf key", async () => {
    const { rootPem, input, spki } = await attestation();
    await expect(verifyAttestationAgainstTrustedRoot(input(), rootPem)).resolves.toEqual({ publicKeySpki: base64Url(spki), counter: 0 });
  });

  test("rejects a chain to another root, including the pinned Apple root", async () => {
    const { input } = await attestation();
    const other = await authority("Other Root");
    await expect(verifyAttestationAgainstTrustedRoot(input(), other.certificate.toString("pem")))
      .rejects.toEqual(new AttestationRejected("untrusted_attestation_root"));
    await expect(verifyAttestation(input())).rejects.toEqual(new AttestationRejected("untrusted_attestation_root"));
  });

  test("rejects a leaf certificate with bytes after its DER encoding", async () => {
    const { rootPem, chain, input } = await attestation();
    const rejection = verifyAttestationAgainstTrustedRoot(input([concatBytes(chain[0], new Uint8Array([0, 0])), chain[1]]), rootPem);
    await expect(rejection).rejects.toEqual(new AttestationRejected("Unexpected data after the ASN.1 structure: 2 trailing bytes"));
  });
});
