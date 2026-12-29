import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsSecretsTab } from "../../src/client/components/admin/SettingsSecretsTab.js";
import type { SettingRow } from "../../src/client/components/admin/types.js";

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

describe("SettingsSecretsTab WCAG 2.2 SC 2.5.3 Label in Name", () => {
  it("starts every settings edit button aria-label with its exact visible label and includes the setting key", () => {
    const settings: readonly SettingRow[] = [
      { key: "moderation_enabled", value_json: "true", description: "Toggle moderation" },
      { key: "daily_limit_inr", value_json: "50", description: "Hosted budget cap" },
      { key: "default_model", value_json: '"sarvam-105b"', description: "Default model id" },
    ];

    const html = renderToStaticMarkup(
      createElement(SettingsSecretsTab, {
        mode: "settings",
        settings,
        secrets: [],
        secretKey: "",
        secretVal: "",
        onUpdateSetting: () => {},
        onSecretKeyChange: () => {},
        onSecretValChange: () => {},
        onUpsertSecret: () => {},
      }),
    );

    const buttonMatches = [
      ...html.matchAll(/<button[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/button>/g),
    ];
    expect(buttonMatches).toHaveLength(settings.length);

    for (let i = 0; i < settings.length; i += 1) {
      const match = buttonMatches[i];
      const setting = settings[i];
      expect(match).toBeDefined();
      expect(setting).toBeDefined();
      if (match === undefined || setting === undefined) {
        continue;
      }
      const ariaLabel = decodeHtmlEntities(match[1] ?? "");
      const visibleText = decodeHtmlEntities(match[2] ?? "");

      expect(visibleText).toBe(`Edit (${setting.value_json})`);
      expect(ariaLabel.startsWith(visibleText)).toBe(true);
      expect(ariaLabel).toContain(setting.key);
      expect(ariaLabel).toBe(`${visibleText} for ${setting.key}`);
    }
  });
});
