import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";
import { expect } from "vitest";
import { hpkeKeySchedule, pushAlertAad, x25519PrivateKey, x25519PublicKey, type PushAlert } from "../src/notifications/push-seal.js";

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

export function readPushAlert(plaintext: Buffer): Pick<PushAlert, "title" | "body" | "sessionId" | "machineId" | "expiresAtMs" | "decisions"> {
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
  offset += 8;
  const target = plaintext[offset++];
  expect([0, 1]).toContain(target);
  const id = text();
  expect(target === 1 || id === "", "a decision id travels only with the Decision Center target").toBe(true);
  expect(plaintext.subarray(offset).every((byte) => byte === 0)).toBe(true);
  return { title, body, sessionId, machineId, expiresAtMs, ...(target === 1 ? { decisions: id ? { id } : {} } : {}) };
}

const recipients = new Map<string, Buffer>();

export function pushRecipient(): { privateKey: Buffer; sealKey: { kid: string; publicKey: string } } {
  const pair = generateKeyPairSync("x25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
  const kid = createHash("sha256").update(publicKey).digest().subarray(0, 8).toString("base64url");
  recipients.set(kid, privateKey);
  return { privateKey, sealKey: { kid, publicKey: publicKey.toString("base64url") } };
}

export function openRelayBody(raw: unknown): Record<string, unknown> {
  const body = (typeof raw === "string" ? JSON.parse(raw) : raw) as { version: number; notificationKind: string; interruptionLevel?: string; requestId: string; kid: string; sealed: string; expiresAt: string };
  expect(Object.keys(body).sort(), "a relay body is the sealed v4 body").toEqual(["expiresAt", "kid", "notificationKind", "requestId", "sealed", "version", ...(body.interruptionLevel ? ["interruptionLevel"] : [])].sort());
  expect(body.version).toBe(2);
  expect(body.sealed).toHaveLength(1_771);
  const privateKey = recipients.get(body.kid);
  if (!privateKey) throw new Error(`no test recipient holds seal key ${body.kid}`);
  const expiresAtMs = Date.parse(body.expiresAt);
  const aad = pushAlertAad({ kid: body.kid, requestId: body.requestId, notificationKind: body.notificationKind,
    ...(body.interruptionLevel ? { interruptionLevel: body.interruptionLevel } : {}), expiresAtMs, title: "", body: "", sessionId: "", machineId: "" });
  const alert = readPushAlert(openPushAlert(privateKey, aad, Buffer.from(body.sealed, "base64url")));
  expect(alert.expiresAtMs).toBe(expiresAtMs);
  return { version: 2, notificationKind: body.notificationKind, ...(body.interruptionLevel ? { interruptionLevel: body.interruptionLevel } : {}),
    requestId: body.requestId, expiresAt: body.expiresAt, title: alert.title, message: alert.body, sessionId: alert.sessionId, machineId: alert.machineId,
    ...(alert.decisions ? { decisions: alert.decisions } : {}) };
}
