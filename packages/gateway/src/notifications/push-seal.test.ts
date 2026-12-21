import { createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { hpkeSeal, pushAlertAad, sealPushAlert, x25519PrivateKey, type PushAlert } from "./push-seal.js";
import { openPushAlert as open, readPushAlert as readAlert } from "../../test-support/push-seal-open.js";

const hex = (value: string) => Buffer.from(value, "hex");

describe("push seal", () => {
  it("reproduces RFC 9180 A.2 base mode", () => {
    const sealed = hpkeSeal(
      hex("4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a"),
      hex("f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600"),
      hex("4f6465206f6e2061204772656369616e2055726e"),
      hex("436f756e742d30"),
      hex("4265617574792069732074727574682c20747275746820626561757479"));
    expect(sealed.toString("hex")).toBe("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a"
      + "1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28");
  });

  it("seals maximum-size fields to exactly 1,328 bytes and refuses one byte more", () => {
    const recipientPublicKey = hex("4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a");
    const alert: PushAlert = {
      kid: "k", requestId: "r", notificationKind: "explicit", expiresAtMs: 2 ** 53 - 1,
      title: "é".repeat(128), body: "b".repeat(512), sessionId: "s".repeat(160), machineId: "m".repeat(256), decisions: { id: "d".repeat(64) },
    };
    expect(sealPushAlert(recipientPublicKey, alert).length).toBe(1_328);
    expect(() => sealPushAlert(recipientPublicKey, { ...alert, title: `${alert.title}x` })).toThrow(RangeError);
    expect(() => sealPushAlert(recipientPublicKey, { ...alert, decisions: { id: "d".repeat(65) } })).toThrow(RangeError);
  });

  it("opens the cross-platform fixture to its stated content and refuses a changed clear field", async () => {
    const fixture = JSON.parse(await readFile(new URL("../../../protocol-fixtures/push-seal.json", import.meta.url), "utf8")) as {
      recipientPrivateKey: string; recipientPublicKey: string; alert: PushAlert; aad: string; sealed: string;
    };
    const privateKey = Buffer.from(fixture.recipientPrivateKey, "base64");
    const sealed = Buffer.from(fixture.sealed, "base64url");
    expect(sealed.length).toBe(1_328);
    expect(createPublicKey(x25519PrivateKey(privateKey)).export({ format: "der", type: "spki" }).subarray(12).toString("base64")).toBe(fixture.recipientPublicKey);
    expect(pushAlertAad(fixture.alert).toString("base64")).toBe(fixture.aad);
    const { title, body, sessionId, machineId, expiresAtMs, decisions } = fixture.alert;
    expect(decisions?.id).toBeTruthy();
    expect(readAlert(open(privateKey, pushAlertAad(fixture.alert), sealed))).toEqual({ title, body, sessionId, machineId, expiresAtMs, decisions });
    expect(() => open(privateKey, pushAlertAad({ ...fixture.alert, interruptionLevel: "active" }), sealed)).toThrow();
  });
});
