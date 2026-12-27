import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminsTab, resolveAdminConfirmingKey } from "../../src/client/components/admin/AdminsTab.js";
import { parseRemovedResult } from "../../src/client/components/admin/types.js";

describe("parseRemovedResult", () => {
  it("validates removed boolean payloads and rejects malformed responses", () => {
    expect(parseRemovedResult({ removed: true })).toEqual({ removed: true });
    expect(parseRemovedResult({ removed: false })).toEqual({ removed: false });
    expect(parseRemovedResult({ removed: "true" })).toBeNull();
    expect(parseRemovedResult({})).toBeNull();
    expect(parseRemovedResult(null)).toBeNull();
  });
});

describe("AdminsTab removal controls", () => {
  it("disables Remove with an accessible explanation when only 1 admin remains", () => {
    const html = renderToStaticMarkup(
      createElement(AdminsTab, {
        admins: [{ provider: "discord", provider_user_id: "1001", note: "bootstrap" }],
        provider: "discord",
        providerUserId: "",
        removingKey: null,
        onProviderChange: () => {},
        onProviderUserIdChange: () => {},
        onAddAdmin: () => {},
        onRemoveAdmin: () => {},
      }),
    );

    expect(html).toContain("Remove");
    expect(html).toContain("disabled");
    expect(html).toContain("cannot remove the last remaining admin");
    expect(html).not.toContain("style=");
  });

  it("enables Remove buttons when multiple admins exist and disables only the active removing row", () => {
    const html = renderToStaticMarkup(
      createElement(AdminsTab, {
        admins: [
          { provider: "discord", provider_user_id: "1001", note: "owner" },
          { provider: "github", provider_user_id: "2002", note: "ops" },
        ],
        provider: "discord",
        providerUserId: "",
        removingKey: "github:2002",
        onProviderChange: () => {},
        onProviderUserIdChange: () => {},
        onAddAdmin: () => {},
        onRemoveAdmin: () => {},
      }),
    );

    expect(html).toContain('aria-label="Remove discord:1001"');
    expect(html).toContain("Removing...");
    expect(html).not.toContain("cannot remove the last remaining admin");
    expect(html).not.toContain("style=");
  });

  it("renders OAuth provider as a select populated with configured providers and fallback", () => {
    const configuredHtml = renderToStaticMarkup(
      createElement(AdminsTab, {
        admins: [{ provider: "github", provider_user_id: "2002", note: null }],
        provider: "github",
        providerUserId: "",
        removingKey: null,
        configuredProviders: [
          { id: "github", displayName: "GitHub", iconKey: "github" },
          { id: "discord", displayName: "Discord", iconKey: "discord" },
        ],
        onProviderChange: () => {},
        onProviderUserIdChange: () => {},
        onAddAdmin: () => {},
        onRemoveAdmin: () => {},
      }),
    );
    expect(configuredHtml).toContain("<select");
    expect(configuredHtml).toContain('<option value="github" selected="">GitHub (github)</option>');
    expect(configuredHtml).toContain('<option value="discord">Discord (discord)</option>');

    const fallbackHtml = renderToStaticMarkup(
      createElement(AdminsTab, {
        admins: [],
        provider: "custom-sso",
        providerUserId: "",
        removingKey: null,
        onProviderChange: () => {},
        onProviderUserIdChange: () => {},
        onAddAdmin: () => {},
        onRemoveAdmin: () => {},
      }),
    );
    expect(fallbackHtml).toContain('<option value="discord">Discord (discord)</option>');
    expect(fallbackHtml).toContain('<option value="github">GitHub (github)</option>');
    expect(fallbackHtml).toContain('<option value="custom-sso" selected="">custom-sso</option>');
    expect(fallbackHtml).not.toContain("style=");
  });

  it("manages single-row two-step removal confirmation transitions cleanly", () => {
    expect(
      resolveAdminConfirmingKey(null, {
        type: "request",
        entryKey: "discord:1001",
        isLastAdmin: true,
      }),
    ).toBeNull();

    expect(
      resolveAdminConfirmingKey(null, {
        type: "request",
        entryKey: "discord:1001",
        isLastAdmin: false,
      }),
    ).toBe("discord:1001");

    // Switching to another row replaces confirmingKey so only one row confirms at a time
    expect(
      resolveAdminConfirmingKey("discord:1001", {
        type: "request",
        entryKey: "github:2002",
        isLastAdmin: false,
      }),
    ).toBe("github:2002");

    expect(resolveAdminConfirmingKey("github:2002", { type: "cancel" })).toBeNull();

    // Sync clears confirmation when list shrinks to 1 admin, target is removed, or removal begins
    expect(
      resolveAdminConfirmingKey("github:2002", {
        type: "sync",
        adminKeys: ["discord:1001", "github:2002"],
        removingKey: null,
      }),
    ).toBe("github:2002");
    expect(
      resolveAdminConfirmingKey("github:2002", {
        type: "sync",
        adminKeys: ["discord:1001", "github:2002"],
        removingKey: "github:2002",
      }),
    ).toBeNull();
    expect(
      resolveAdminConfirmingKey("github:2002", {
        type: "sync",
        adminKeys: ["discord:1001"],
        removingKey: null,
      }),
    ).toBeNull();
  });
});
