/**
 * Test-only Uint8Array.fromBase64 shim for Node 22 under Vitest.
 * Cloudflare Workers (compatibility_date >= 2026-12-24) provides native
 * Uint8Array.fromBase64, whereas Node 22 does not expose it yet.
 */

interface Uint8ArrayConstructorWithFromBase64 {
  fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DECODE_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i += 1) {
  DECODE_TABLE[ALPHABET.charCodeAt(i)] = i;
}

export function strictFromBase64(input: string): Uint8Array<ArrayBuffer> {
  if (typeof input !== "string") {
    throw new TypeError("Uint8Array.fromBase64 requires a string argument.");
  }
  const cleaned = input.replace(/[\t\n\f\r ]+/g, "");
  const len = cleaned.length;
  if (len === 0) {
    return new Uint8Array(0);
  }
  let padding = 0;
  if (cleaned.endsWith("==")) {
    padding = 2;
  } else if (cleaned.endsWith("=")) {
    padding = 1;
  }
  if (padding > 0 && len % 4 !== 0) {
    throw new SyntaxError("Invalid base64 string.");
  }
  const effectiveLen = len - padding;
  if (effectiveLen === 0 || effectiveLen % 4 === 1) {
    throw new SyntaxError("Invalid base64 string.");
  }

  const outLen = Math.floor((effectiveLen * 3) / 4);
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let i = 0;
  const fullQuadsEnd = effectiveLen - (effectiveLen % 4);

  while (i < fullQuadsEnd) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? (DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (DECODE_TABLE[c1] ?? -1) : -1;
    const v2 = c2 < 128 ? (DECODE_TABLE[c2] ?? -1) : -1;
    const v3 = c3 < 128 ? (DECODE_TABLE[c3] ?? -1) : -1;
    if ((v0 | v1 | v2 | v3) < 0) {
      throw new SyntaxError("Invalid base64 string.");
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos] = (triple >>> 16) & 0xff;
    out[outPos + 1] = (triple >>> 8) & 0xff;
    out[outPos + 2] = triple & 0xff;
    outPos += 3;
    i += 4;
  }

  const rem = effectiveLen - i;
  if (rem === 2) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const v0 = c0 < 128 ? (DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (DECODE_TABLE[c1] ?? -1) : -1;
    if ((v0 | v1) < 0) {
      throw new SyntaxError("Invalid base64 string.");
    }
    out[outPos] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const v0 = c0 < 128 ? (DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (DECODE_TABLE[c1] ?? -1) : -1;
    const v2 = c2 < 128 ? (DECODE_TABLE[c2] ?? -1) : -1;
    if ((v0 | v1 | v2) < 0) {
      throw new SyntaxError("Invalid base64 string.");
    }
    const pair = (v0 << 12) | (v1 << 6) | v2;
    out[outPos] = (pair >>> 10) & 0xff;
    out[outPos + 1] = (pair >>> 2) & 0xff;
  }

  return out;
}

const uint8Ctor = Uint8Array as unknown as Uint8ArrayConstructorWithFromBase64;
if (typeof uint8Ctor.fromBase64 !== "function") {
  Object.defineProperty(Uint8Array, "fromBase64", {
    value: strictFromBase64,
    writable: true,
    configurable: true,
  });
}
