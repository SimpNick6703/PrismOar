import { describe, expect, it } from "vitest";
import {
  isProtectedSecretKey,
  maskSecretHint,
} from "../../src/worker/settings-store.js";

describe("settings-store helpers", () => {
  it("masks secrets to last 4 characters only", () => {
    expect(maskSecretHint("sk-1234567890abcd")).toBe("abcd");
    expect(maskSecretHint("abc")).toBe("");
    expect(maskSecretHint("")).toBe("");
  });

  it("protects lockout-critical keys from UI deletion", () => {
    expect(isProtectedSecretKey("CREDENTIAL_ENCRYPTION_KEY")).toBe(true);
    expect(isProtectedSecretKey("API_AUTH_SECRET")).toBe(true);
    expect(isProtectedSecretKey("OAUTH_DISCORD_CLIENT_SECRET")).toBe(true);
    expect(isProtectedSecretKey("otlp.dest_1.authorization")).toBe(false);
    expect(isProtectedSecretKey("SARVAM_API_KEY")).toBe(false);
  });
});
