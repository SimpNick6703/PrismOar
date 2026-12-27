import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_POPOVER_PANEL_ID,
  AuthPopover,
  handleAuthPopoverKeyDown,
  shouldCloseAuthPopoverOnOutsidePointer,
  type AuthPopoverUser,
  type AuthProviderInfo,
} from "../../src/client/components/AuthPopover.js";
import { BlueprintLanding } from "../../src/client/components/BlueprintLanding.js";
import {
  CreditMeter,
  SettingsView,
  buildCreditMeterProps,
  type CreditsData,
} from "../../src/client/components/SettingsView.js";

function makeCredits(overrides: Partial<CreditsData> = {}): CreditsData {
  return {
    percentUsed: 42,
    dailyLimitInr: 50,
    expiresAt: "2026-12-31T00:00:00.000Z",
    byokSaved: false,
    byokExpiresAt: null,
    ...overrides,
  };
}

describe("SettingsView credit meter and responsive layout ARIA", () => {
  it("clamps percentUsed to [0, 100] and formats valueText for normal and BYOK states", () => {
    expect(buildCreditMeterProps(null)).toEqual({ valueNow: 0, valueText: "0% used" });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: 0 }))).toEqual({
      valueNow: 0,
      valueText: "0% used",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: 42.6 }))).toEqual({
      valueNow: 43,
      valueText: "43% used",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: -12 }))).toEqual({
      valueNow: 0,
      valueText: "0% used",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: 185 }))).toEqual({
      valueNow: 100,
      valueText: "100% used",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: Number.NaN }))).toEqual({
      valueNow: 0,
      valueText: "0% used",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: 75, byokSaved: true }))).toEqual({
      valueNow: 75,
      valueText: "BYOK active",
    });
    expect(buildCreditMeterProps(makeCredits({ percentUsed: 20, byokSaved: false }), true)).toEqual(
      {
        valueNow: 20,
        valueText: "BYOK active",
      },
    );
  });

  it("renders native CSP-safe role=meter with bounded ARIA value attributes", () => {
    const normalHtml = renderToStaticMarkup(
      createElement(CreditMeter, { credits: makeCredits({ percentUsed: 64 }) }),
    );
    expect(normalHtml).toContain("<meter");
    expect(normalHtml).toContain('class="credit-meter"');
    expect(normalHtml).toContain('role="meter"');
    expect(normalHtml).toContain('min="0"');
    expect(normalHtml).toContain('max="100"');
    expect(normalHtml).toContain('value="64"');
    expect(normalHtml).toContain('aria-label="Hosted credits used"');
    expect(normalHtml).toContain('aria-valuemin="0"');
    expect(normalHtml).toContain('aria-valuemax="100"');
    expect(normalHtml).toContain('aria-valuenow="64"');
    expect(normalHtml).toContain('aria-valuetext="64% used"');
    expect(normalHtml).not.toContain("style=");

    const overHtml = renderToStaticMarkup(
      createElement(CreditMeter, { credits: makeCredits({ percentUsed: 140 }) }),
    );
    expect(overHtml).toContain('aria-valuenow="100"');
    expect(overHtml).toContain('aria-valuetext="100% used"');

    const byokHtml = renderToStaticMarkup(
      createElement(CreditMeter, { credits: makeCredits({ percentUsed: 20, byokSaved: true }) }),
    );
    expect(byokHtml).toContain('aria-valuenow="20"');
    expect(byokHtml).toContain('aria-valuetext="BYOK active"');

    const sessionByokHtml = renderToStaticMarkup(
      createElement(CreditMeter, {
        credits: makeCredits({ percentUsed: 20, byokSaved: false }),
        sessionByokActive: true,
      }),
    );
    expect(sessionByokHtml).toContain('aria-valuenow="20"');
    expect(sessionByokHtml).toContain('aria-valuetext="BYOK active"');
  });

  it("renders SettingsView with responsive settings-grid and labeled BYOK input", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsView, { userAuditLogEnabled: false }),
    );
    expect(html).toContain('class="settings-grid"');
    expect(html).not.toContain("grid-template-columns");
    expect(html).toContain('for="byok-api-key-input"');
    expect(html).toContain('id="byok-api-key-input"');
    expect(html).toContain('role="meter"');
  });
});

describe("BlueprintLanding suggestion list ARIA group", () => {
  it("adds role=group to div.suggestion-list with aria-label", () => {
    const html = renderToStaticMarkup(
      createElement(BlueprintLanding, {
        signedIn: false,
        recentPaths: [],
        onStartCustomPath: () => {},
        onOpenRecentPath: () => {},
        onOpenStarter: (_starterId: string) => {},
        onSignInClick: () => {},
      }),
    );
    expect(html).toContain(
      'class="suggestion-list" role="group" aria-label="Suggested starting prompts"',
    );
    expect(html).toContain("Outage Root-Cause Lab");
    expect(html).toContain("System Design Tradeoff Graph");
    expect(html).toContain("Auth &amp; Edge Security Walkthrough");
  });
});

describe("AuthPopover disclosure markup and dismissal behavior", () => {
  const providers: readonly AuthProviderInfo[] = [
    { id: "github", displayName: "GitHub", iconKey: "github" },
  ];

  const adminUser: AuthPopoverUser = {
    user: { id: "u-1", displayName: "Admin", avatarUrl: null },
    actualRole: "admin",
    effectiveRole: "admin",
    previewRole: null,
  };

  it("renders disclosure ARIA attributes when closed and open without role=menu", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: false,
        onOpenChange: () => {},
        me: null,
        providers,
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(closedHtml).toContain('aria-expanded="false"');
    expect(closedHtml).toContain(`aria-controls="${AUTH_POPOVER_PANEL_ID}"`);
    expect(closedHtml).not.toContain(`id="${AUTH_POPOVER_PANEL_ID}"`);

    const openSignedOutHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: true,
        onOpenChange: () => {},
        me: null,
        providers,
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(openSignedOutHtml).toContain('aria-expanded="true"');
    expect(openSignedOutHtml).toContain(`id="${AUTH_POPOVER_PANEL_ID}"`);
    expect(openSignedOutHtml).toContain('role="region"');
    expect(openSignedOutHtml).toContain('aria-label="Sign in options"');
    expect(openSignedOutHtml).not.toContain('role="menu"');
    expect(openSignedOutHtml).toContain("Continue with GitHub");

    const openEmptyProvidersHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: true,
        onOpenChange: () => {},
        me: null,
        providers: [],
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(openEmptyProvidersHtml).toContain("No OAuth providers configured.");
    expect(openEmptyProvidersHtml).not.toContain('role="menu"');

    const openSignedInHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: true,
        onOpenChange: () => {},
        me: adminUser,
        providers,
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(openSignedInHtml).toContain('aria-expanded="true"');
    expect(openSignedInHtml).toContain('role="region"');
    expect(openSignedInHtml).toContain('aria-label="Account actions"');
    expect(openSignedInHtml).not.toContain('role="menu"');
    expect(openSignedInHtml).toContain("View as User");
    expect(openSignedInHtml).toContain("Sign out");
  });

  it("closes on Escape and restores focus to the trigger button", () => {
    const onClose = vi.fn();
    const focusTrigger = vi.fn();

    expect(handleAuthPopoverKeyDown("Enter", onClose, focusTrigger)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(focusTrigger).not.toHaveBeenCalled();

    expect(handleAuthPopoverKeyDown("Escape", onClose, focusTrigger)).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(focusTrigger).toHaveBeenCalledTimes(1);
  });

  it("dismisses on outside pointerdown but ignores inside clicks", () => {
    expect(shouldCloseAuthPopoverOnOutsidePointer(false)).toBe(true);
    expect(shouldCloseAuthPopoverOnOutsidePointer(true)).toBe(false);
  });
});
