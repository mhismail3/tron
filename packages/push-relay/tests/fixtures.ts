import * as x509 from "@peculiar/x509";
import { encode } from "cbor-x";
import type { NotificationRequest } from "../src/contracts";
import { base64Url, concatBytes, decodeBase64Url, ownedBuffer, sha256, utf8 } from "../src/crypto";

export const notification = {
  version: 1,
  kind: "agent_alert",
  notificationKind: "ask",
  requestId: "request-identifier-0001",
  message: "Tron needs your input.",
  expiresAt: "2099-01-01T00:00:00.000Z",
} satisfies NotificationRequest;

export const testGrant = {
  grantId: "grant-identifier-00001",
  secret: "test-grant-secret-with-enough-entropy",
  installationId: "installation-identifier-00001",
  bindingHash: "ab".repeat(32),
  deviceToken: "cd".repeat(48),
  keyId: "k".repeat(43),
};

const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
const notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

export interface Authority { certificate: x509.X509Certificate; keys: CryptoKeyPair }

async function keyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]) as CryptoKeyPair;
}

export async function authority(name: string, issuer?: Authority): Promise<Authority> {
  x509.cryptoProvider.set(crypto);
  const keys = await keyPair();
  const extensions = [
    new x509.BasicConstraintsExtension(true, issuer ? 0 : undefined, true),
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
  ];
  const certificate = issuer
    ? await x509.X509CertificateGenerator.create({
      serialNumber: "02", subject: `CN=${name}`, issuer: issuer.certificate.subject, notBefore, notAfter,
      signingAlgorithm: algorithm, publicKey: keys.publicKey, signingKey: issuer.keys.privateKey, extensions,
    })
    : await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01", name: `CN=${name}`, notBefore, notAfter, signingAlgorithm: algorithm, keys, extensions,
    });
  return { certificate, keys };
}

export async function appAttestAuthority() {
  const root = await authority("Test App Attest Root");
  return { root, intermediate: await authority("Test App Attest Intermediate", root) };
}

export async function appAttestKey() {
  const keys = await keyPair();
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  return { keys, raw, spki, keyId: base64Url(await sha256(raw)) };
}

export async function attest(
  issuer: Awaited<ReturnType<typeof appAttestAuthority>>,
  key: Awaited<ReturnType<typeof appAttestKey>>,
  appId: string,
  clientDataHash: Uint8Array,
  extensions: Uint8Array = new Uint8Array(),
) {
  const keyId = decodeBase64Url(key.keyId);
  const credentialPublicKey = new Uint8Array(encode(new Map<number, unknown>([
    [1, 2], [3, -7], [-1, 1], [-2, key.raw.slice(1, 33)], [-3, key.raw.slice(33, 65)],
  ])));
  const authData = concatBytes(
    await sha256(utf8(appId)), new Uint8Array([0x40]), new Uint8Array(4), utf8("appattestdevelop"),
    new Uint8Array([0, keyId.byteLength]), keyId, credentialPublicKey, extensions,
  );
  const nonce = await sha256(concatBytes(authData, clientDataHash));
  const leaf = await x509.X509CertificateGenerator.create({
    serialNumber: "03", subject: "CN=Test App Attest Leaf", issuer: issuer.intermediate.certificate.subject, notBefore, notAfter,
    signingAlgorithm: algorithm, publicKey: key.keys.publicKey, signingKey: issuer.intermediate.keys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.Extension("1.2.840.113635.100.8.2", false, ownedBuffer(concatBytes(new Uint8Array([0x30, 0x24, 0xa1, 0x22, 0x04, 0x20]), nonce))),
    ],
  });
  const chain = [new Uint8Array(leaf.rawData), new Uint8Array(issuer.intermediate.certificate.rawData)];
  const object = (x5c: Uint8Array[] = chain) =>
    base64Url(new Uint8Array(encode({ fmt: "apple-appattest", attStmt: { x5c, receipt: new Uint8Array(16) }, authData })));
  return { chain, object };
}
