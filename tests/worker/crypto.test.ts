import { describe, expect, it } from "vitest";
import {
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
