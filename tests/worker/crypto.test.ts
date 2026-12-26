import { describe, expect, it, vi } from "vitest";
import {
  clearAesKeyCache,
  decryptWithAad,
  encryptWithAad,
  generateOpaqueToken,
  sha256Hex,
} from "../../src/worker/crypto.js";

function makeBase64Key(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

describe("crypto (AES-256-GCM + AAD + SHA-256)", () => {
  it("encrypts and decrypts cleanly with matching AAD and rejects swapped AAD", async () => {
    const key = makeBase64Key();
    const secret = "sk-test-byok-value-123456";
    const encrypted = await encryptWithAad(secret, key, "usr_alpha");

    expect(encrypted.ciphertext).not.toContain(secret);
    expect(await decryptWithAad(encrypted, key, "usr_alpha")).toBe(secret);
    await expect(decryptWithAad(encrypted, key, "usr_beta")).rejects.toThrow();
  });

  it("caches imported AES-GCM CryptoKey instances per key material and usage and supports key rotation", async () => {
    clearAesKeyCache();
    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    try {
      const key1 = makeBase64Key();
      const key2 = makeBase64Key();

      const enc1 = await encryptWithAad("secret-one", key1, "usr_1");
      const enc2 = await encryptWithAad("secret-two", key1, "usr_1");
      expect(importSpy).toHaveBeenCalledTimes(1);

      expect(await decryptWithAad(enc1, key1, "usr_1")).toBe("secret-one");
      expect(await decryptWithAad(enc2, key1, "usr_1")).toBe("secret-two");
      expect(importSpy).toHaveBeenCalledTimes(2);

      const encRotated = await encryptWithAad("secret-three", key2, "usr_1");
      expect(await decryptWithAad(encRotated, key2, "usr_1")).toBe("secret-three");
      expect(importSpy).toHaveBeenCalledTimes(4);

      await expect(encryptWithAad("bad", btoa("too-short"), "usr_1")).rejects.toThrow(
        "32 bytes",
      );
      expect(importSpy).toHaveBeenCalledTimes(4);
    } finally {
      importSpy.mockRestore();
      clearAesKeyCache();
    }
  });

  it("generates unique 256-bit opaque tokens and deterministic SHA-256 hex", async () => {
    const t1 = generateOpaqueToken();
    const t2 = generateOpaqueToken();
    expect(t1).not.toBe(t2);
    expect(t1.length).toBeGreaterThanOrEqual(40);

    const h1 = await sha256Hex("hello");
    const h2 = await sha256Hex("hello");
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });
});
