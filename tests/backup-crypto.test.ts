// @vitest-environment jsdom
/**
 * Archive encryption: AES-GCM envelope roundtrip via WebCrypto.
 *
 * Pins password and recovery-code unwrap, wrong-credential rejection, tamper
 * detection, and the plain-vs-encrypted archive magic check. No dependency;
 * subtle comes from the platform.
 */
import { describe, expect, it } from "vitest";
import {
  MAGIC,
  decryptArchive,
  encryptArchive,
  generateRecoveryCode,
  isEncryptedArchive,
} from "@core/backup/backupCrypto";

const PLAIN = new TextEncoder().encode("= Hello vault\n\nbody bytes \u00ff");

describe("recovery code", () => {
  it("is a 24-char Crockford base32 value in six groups", () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
  });

  it("differs between generations", () => {
    expect(generateRecoveryCode()).not.toBe(generateRecoveryCode());
  });
});

describe("encryptArchive / decryptArchive", () => {
  it("roundtrips through the password", async () => {
    const code = generateRecoveryCode();
    const envelope = await encryptArchive(PLAIN, "correct horse battery", code);
    expect(isEncryptedArchive(envelope)).toBe(true);
    const plain = await decryptArchive(envelope, { password: "correct horse battery" });
    expect(plain.length).toBe(PLAIN.length);
    expect(Array.from(plain)).toEqual(Array.from(PLAIN));
  });

  it("roundtrips through the recovery code (separated or spaced)", async () => {
    const code = generateRecoveryCode();
    const envelope = await encryptArchive(PLAIN, "pw-secret", code);
    const typed = code.replace(/(.{4})/g, "$1 ").trim();
    const plain = await decryptArchive(envelope, { recoveryCode: typed });
    expect(plain.length).toBe(PLAIN.length);
    expect(Array.from(plain)).toEqual(Array.from(PLAIN));
  });

  it("rejects a wrong password", async () => {
    const envelope = await encryptArchive(PLAIN, "right-password", generateRecoveryCode());
    await expect(decryptArchive(envelope, { password: "wrong-password" })).rejects.toThrow();
  });

  it("rejects a wrong recovery code", async () => {
    const envelope = await encryptArchive(PLAIN, "pw", generateRecoveryCode());
    await expect(decryptArchive(envelope, { recoveryCode: "ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ" })).rejects.toThrow();
  });

  it("rejects a tampered ciphertext", async () => {
    const envelope = await encryptArchive(PLAIN, "pw", generateRecoveryCode());
    const tampered = envelope.slice();
    // Last header byte is the final base64 character of the ciphertext.
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptArchive(tampered, { password: "pw" })).rejects.toThrow();
  });

  it("rejects an empty password", async () => {
    await expect(encryptArchive(PLAIN, "", generateRecoveryCode())).rejects.toThrow();
  });

  it("does not expose the password or code in the envelope", async () => {
    const password = "olive-branch-42";
    const code = generateRecoveryCode();
    const envelope = await encryptArchive(PLAIN, password, code);
    const text = new TextDecoder().decode(envelope);
    expect(text).not.toContain(password);
    expect(text).not.toContain(code);
  });
});

describe("envelope header bounds", () => {
  it("rejects a truncated envelope with a clear corruption error", async () => {
    const envelope = await encryptArchive(PLAIN, "pw", generateRecoveryCode());
    const truncated = envelope.slice(0, Math.floor(envelope.length / 2));
    await expect(decryptArchive(truncated, { password: "pw" })).rejects.toThrow(
      /corrupted|out of bounds/,
    );
  });

  it("rejects a malicious oversized header length without crashing", async () => {
    const envelope = await encryptArchive(PLAIN, "pw", generateRecoveryCode());
    const forged = envelope.slice();
    new DataView(forged.buffer, forged.byteOffset).setUint32(
      MAGIC.length,
      0xffffffff,
      false,
    );
    await expect(decryptArchive(forged, { password: "pw" })).rejects.toThrow(
      /out of bounds/,
    );
  });

  it("rejects a zero header length", async () => {
    const envelope = new Uint8Array(MAGIC.length + 4);
    envelope.set(MAGIC, 0);
    await expect(decryptArchive(envelope, { password: "pw" })).rejects.toThrow(
      /corrupted|out of bounds/,
    );
  });
});

describe("isEncryptedArchive", () => {
  it("recognizes the envelope magic", async () => {
    const envelope = await encryptArchive(PLAIN, "pw", generateRecoveryCode());
    expect(isEncryptedArchive(envelope)).toBe(true);
  });

  it("treats a plain ZIP as not encrypted", () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]); // PK..
    expect(isEncryptedArchive(zip)).toBe(false);
  });

  it("rejects too-short input", () => {
    expect(isEncryptedArchive(new Uint8Array([1, 2, 3]))).toBe(false);
  });
});
