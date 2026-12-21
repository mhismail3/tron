import { createCipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

const INFO = Buffer.from("tron-push-v1");
const VERSION = 1;
const PLAINTEXT_BYTES = 1_280;
const KEM_SUITE = Buffer.from("KEM\x00\x20", "latin1");
const HPKE_SUITE = Buffer.from("HPKE\x00\x20\x00\x01\x00\x03", "latin1");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const EMPTY = Buffer.alloc(0);

export interface PushAlert {
  kid: string;
  requestId: string;
  notificationKind: string;
  interruptionLevel?: string;
  expiresAtMs: number;
  title: string;
  body: string;
  sessionId: string;
  machineId: string;
  decisions?: { id?: string };
}

export const x25519PrivateKey = (raw: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
export const x25519PublicKey = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });

export function isX25519PublicKey(raw: Buffer): boolean {
  try {
    diffieHellman({ privateKey: generateKeyPairSync("x25519").privateKey, publicKey: x25519PublicKey(raw) });
    return true;
  } catch { return false; }
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function field(value: Buffer, limit = 0xffff): Buffer {
  if (value.length > limit) throw new RangeError(`push seal field exceeds ${limit} bytes`);
  return Buffer.concat([u16(value.length), value]);
}

function u64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function labeledExtract(suite: Buffer, salt: Buffer, label: string, ikm: Buffer): Buffer {
  return createHmac("sha256", salt).update(Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm])).digest();
}

function labeledExpand(suite: Buffer, prk: Buffer, label: string, info: Buffer, length: number): Buffer {
  return createHmac("sha256", prk)
    .update(Buffer.concat([u16(length), Buffer.from("HPKE-v1"), suite, Buffer.from(label), info, Buffer.of(1)]))
    .digest()
    .subarray(0, length);
}

export function hpkeKeySchedule(dh: Buffer, enc: Buffer, recipientPublicKey: Buffer, info: Buffer): { key: Buffer; nonce: Buffer } {
  const kemContext = Buffer.concat([enc, recipientPublicKey]);
  const sharedSecret = labeledExpand(KEM_SUITE, labeledExtract(KEM_SUITE, EMPTY, "eae_prk", dh), "shared_secret", kemContext, 32);
  const context = Buffer.concat([Buffer.of(0), labeledExtract(HPKE_SUITE, EMPTY, "psk_id_hash", EMPTY), labeledExtract(HPKE_SUITE, EMPTY, "info_hash", info)]);
  const secret = labeledExtract(HPKE_SUITE, sharedSecret, "secret", EMPTY);
  return { key: labeledExpand(HPKE_SUITE, secret, "key", context, 32), nonce: labeledExpand(HPKE_SUITE, secret, "base_nonce", context, 12) };
}

export function hpkeSeal(recipientPublicKey: Buffer, ephemeralPrivateKey: Buffer, info: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const privateKey = x25519PrivateKey(ephemeralPrivateKey);
  const enc = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length);
  const dh = diffieHellman({ privateKey, publicKey: x25519PublicKey(recipientPublicKey) });
  const { key, nonce } = hpkeKeySchedule(dh, enc, recipientPublicKey, info);
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  return Buffer.concat([enc, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function pushAlertAad(alert: PushAlert): Buffer {
  return Buffer.concat([
    field(INFO),
    ...[alert.kid, alert.requestId, alert.notificationKind, alert.interruptionLevel ?? ""].map((text) => field(Buffer.from(text))),
    field(u64(alert.expiresAtMs)),
  ]);
}

export function sealPushAlert(recipientPublicKey: Buffer, alert: PushAlert,
  ephemeralPrivateKey = generateKeyPairSync("x25519").privateKey.export({ format: "der", type: "pkcs8" }).subarray(PKCS8_PREFIX.length)): Buffer {
  const plaintext = Buffer.alloc(PLAINTEXT_BYTES);
  Buffer.concat([
    Buffer.of(VERSION),
    field(Buffer.from(alert.title), 256),
    field(Buffer.from(alert.body), 512),
    field(Buffer.from(alert.sessionId), 160),
    field(Buffer.from(alert.machineId), 256),
    u64(alert.expiresAtMs),
    Buffer.of(alert.decisions ? 1 : 0),
    field(Buffer.from(alert.decisions?.id ?? ""), 64),
  ]).copy(plaintext);
  return hpkeSeal(recipientPublicKey, ephemeralPrivateKey, INFO, pushAlertAad(alert), plaintext);
}
