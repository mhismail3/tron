import { createDecipheriv, createPublicKey, diffieHellman } from "node:crypto";
import { expect } from "vitest";
import { hpkeKeySchedule, x25519PrivateKey, x25519PublicKey, type PushAlert } from "../src/notifications/push-seal.js";

export function openPushAlert(recipientPrivateKey: Buffer, aad: Buffer, sealed: Buffer): Buffer {
  const privateKey = x25519PrivateKey(recipientPrivateKey);
  const recipientPublicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12);
  const enc = sealed.subarray(0, 32);
  const { key, nonce } = hpkeKeySchedule(diffieHellman({ privateKey, publicKey: x25519PublicKey(enc) }), enc, recipientPublicKey, Buffer.from("tron-push-v1"));
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad, { plaintextLength: sealed.length - 48 });
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(32, sealed.length - 16)), decipher.final()]);
}

export function readPushAlert(plaintext: Buffer): Pick<PushAlert, "title" | "body" | "sessionId" | "machineId" | "expiresAtMs"> {
  expect(plaintext.length).toBe(1_280);
  expect(plaintext[0]).toBe(1);
  let offset = 1;
  const text = () => {
    const length = plaintext.readUInt16BE(offset);
    const value = plaintext.subarray(offset + 2, offset + 2 + length).toString("utf8");
    offset += 2 + length;
    return value;
  };
  const [title, body, sessionId, machineId] = [text(), text(), text(), text()];
  const expiresAtMs = Number(plaintext.readBigUInt64BE(offset));
  expect(plaintext.subarray(offset + 8).every((byte) => byte === 0)).toBe(true);
  return { title, body, sessionId, machineId, expiresAtMs };
}
