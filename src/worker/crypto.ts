export interface EncryptedPayload {
  readonly ciphertext: string;
  readonly iv: string;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

const MAX_AES_KEY_CACHE_ENTRIES = 16;
const aesKeyCache = new Map<string, CryptoKey>();

/**
 * Clears the isolate-level AES-GCM CryptoKey cache (used by unit tests).
 */
export function clearAesKeyCache(): void {
  aesKeyCache.clear();
}

async function importAesKey(base64Key: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const cacheKey = `${usage}:${base64Key}`;
  const cached = aesKeyCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const raw = base64ToBytes(base64Key);
  if (raw.byteLength !== 32) {
    throw new Error("CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes.");
  }
  const imported = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
  if (aesKeyCache.size >= MAX_AES_KEY_CACHE_ENTRIES) {
    const oldestKey = aesKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      aesKeyCache.delete(oldestKey);
    }
  }
  aesKeyCache.set(cacheKey, imported);
  return imported;
}

/**
 * Encrypts plaintext using AES-256-GCM bound to additional authenticated data (AAD).
 *
 * Example:
 * ```ts
 * const payload = await encryptWithAad(apiKey, env.CREDENTIAL_ENCRYPTION_KEY, userId);
 * ```
 */
export async function encryptWithAad(
  plaintext: string,
  base64Key: string,
  aad: string,
): Promise<EncryptedPayload> {
  const key = await importAesKey(base64Key, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: TEXT_ENCODER.encode(aad) },
    key,
    TEXT_ENCODER.encode(plaintext),
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    iv: bytesToBase64(iv),
  };
}

/**
 * Decrypts an AES-256-GCM payload; throws if key, ciphertext, IV, or AAD mismatches.
 *
 * Example:
 * ```ts
 * const apiKey = await decryptWithAad(row, env.CREDENTIAL_ENCRYPTION_KEY, userId);
 * ```
 */
export async function decryptWithAad(
  payload: EncryptedPayload,
  base64Key: string,
  aad: string,
): Promise<string> {
  const key = await importAesKey(base64Key, "decrypt");
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(payload.iv),
      additionalData: TEXT_ENCODER.encode(aad),
    },
    key,
    base64ToBytes(payload.ciphertext),
  );
  return TEXT_DECODER.decode(decrypted);
}

/**
 * Generates a URL-safe base64 256-bit cryptographically random opaque token.
 *
 * Example:
 * ```ts
 * const token = generateOpaqueToken();
 * ```
 */
export function generateOpaqueToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Computes lowercase hexadecimal SHA-256 digest of a byte buffer.
 */
export async function sha256HexBytes(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes lowercase hexadecimal SHA-256 digest of a UTF-8 string.
 *
 * Example:
 * ```ts
 * const digest = await sha256Hex("payload");
 * ```
 */
export async function sha256Hex(value: string): Promise<string> {
  return sha256HexBytes(TEXT_ENCODER.encode(value));
}
