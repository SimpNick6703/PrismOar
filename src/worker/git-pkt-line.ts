import { concatBytes } from "./git-pack-codec.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const PKT_LEN_HEX_PATTERN = /^[0-9a-fA-F]{4}$/;

/**
 * Encodes a single Git Smart HTTP v1 pkt-line frame prefixed with its 4-hex length.
 */
export function encodePktLine(payload: string): Uint8Array<ArrayBuffer> {
  const data = TEXT_ENCODER.encode(payload);
  const lenHex = (data.byteLength + 4).toString(16).padStart(4, "0");
  return concatBytes([TEXT_ENCODER.encode(lenHex), data]);
}

/**
 * Strictly parses Git Smart HTTP v1 pkt-line frames (4-hex length headers and
 * `0000` flush packets) into decoded lines with one trailing LF/CRLF stripped.
 */
export function parsePktLineLines(bytes: Uint8Array): string[] {
  const lines: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error("Artifacts git-receive-pack returned a truncated pkt-line header.");
    }
    const lenHex = TEXT_DECODER.decode(bytes.subarray(offset, offset + 4));
    if (!PKT_LEN_HEX_PATTERN.test(lenHex)) {
      throw new Error("Artifacts git-receive-pack returned a malformed pkt-line length.");
    }
    const frameLen = Number.parseInt(lenHex, 16);
    if (frameLen === 0) {
      offset += 4;
      continue;
    }
    if (frameLen < 4) {
      throw new Error("Artifacts git-receive-pack returned an invalid pkt-line frame length.");
    }
    if (offset + frameLen > bytes.byteLength) {
      throw new Error("Artifacts git-receive-pack returned a truncated pkt-line payload.");
    }
    const payload = bytes.subarray(offset + 4, offset + frameLen);
    lines.push(TEXT_DECODER.decode(payload).replace(/\r?\n$/, ""));
    offset += frameLen;
  }
  return lines;
}
