import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeStroke } from "../../src/client/components/workspace/parsers.js";

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const STYLES_CSS = readFileSync(resolve(process.cwd(), "src/client/styles.css"), "utf8");

function parseThemeBlock(css: string, selector: string): ReadonlyMap<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (match === null) {
    throw new Error(`Missing CSS theme block for selector: ${selector}`);
  }
  const body = match[1] ?? "";
  const tokens = new Map<string, string>();
  for (const propMatch of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const key = propMatch[1];
    const value = propMatch[2];
    if (key !== undefined && value !== undefined) {
      tokens.set(key.trim(), value.trim());
    }
  }
  return tokens;
}

function parseColor(raw: string): RgbaColor {
  const hexMatch = raw.match(/^#([0-9a-f]{6})$/i);
  if (hexMatch !== null) {
    const hex = hexMatch[1] ?? "";
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgbaMatch = raw.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i,
  );
  if (rgbaMatch !== null) {
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
    };
  }
  throw new Error(`Unsupported color token format: ${raw}`);
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const alpha = fg.a;
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function linearizeChannel(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: RgbaColor): number {
  return (
    0.2126 * linearizeChannel(color.r) +
    0.7152 * linearizeChannel(color.g) +
    0.0722 * linearizeChannel(color.b)
  );
}

function contrastRatio(c1: RgbaColor, c2: RgbaColor): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function requireToken(tokens: ReadonlyMap<string, string>, name: string): RgbaColor {
  const value = tokens.get(name);
  if (value === undefined) {
    throw new Error(`Missing required CSS token: ${name}`);
  }
  return parseColor(value);
}

describe("WCAG 2.2 AA contrast tokens (dark and light themes)", () => {
  const themes = [
    { name: "dark", tokens: parseThemeBlock(STYLES_CSS, ":root") },
    { name: "light", tokens: parseThemeBlock(STYLES_CSS, '[data-theme="light"]') },
  ] as const;

  const surfaceNames = ["--bg", "--bg-elev", "--bg-panel", "--bg-inset"] as const;

  for (const theme of themes) {
    it(`meets SC 1.4.11 (>= 3.00:1) for interactive control borders in ${theme.name} theme`, () => {
      const controlBorder = requireToken(theme.tokens, "--border-control");
      const controlHover = requireToken(theme.tokens, "--border-control-hover");

      for (const surfaceName of surfaceNames) {
        const surface = requireToken(theme.tokens, surfaceName);
        expect(
          contrastRatio(controlBorder, surface),
          `${theme.name} --border-control vs ${surfaceName}`,
        ).toBeGreaterThanOrEqual(3.0);
        expect(
          contrastRatio(controlHover, surface),
          `${theme.name} --border-control-hover vs ${surfaceName}`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    });

    it(`meets SC 1.4.3 (>= 4.50:1) for colored state text on composited tinted surfaces in ${theme.name} theme`, () => {
      const pairs = [
        { text: "--text-accent", fill: "--accent-soft" },
        { text: "--text-add", fill: "--add-soft" },
        { text: "--text-danger", fill: "--danger-soft" },
      ] as const;

      for (const pair of pairs) {
        const fg = requireToken(theme.tokens, pair.text);
        const tint = requireToken(theme.tokens, pair.fill);
        for (const surfaceName of surfaceNames) {
          const surface = requireToken(theme.tokens, surfaceName);
          const effectiveBg = compositeOver(tint, surface);
          expect(
            contrastRatio(fg, effectiveBg),
            `${theme.name} ${pair.text} on ${pair.fill} over ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`meets SC 1.4.3 (>= 4.50:1) for opaque teal trigger/badge and detour badge in ${theme.name} theme`, () => {
      const tealText = requireToken(theme.tokens, "--teal-text");
      const tealSoft = requireToken(theme.tokens, "--teal-soft");
      const tealHover = requireToken(theme.tokens, "--teal-hover");
      expect(tealSoft.a).toBe(1);
      expect(tealHover.a).toBe(1);

      expect(
        contrastRatio(tealText, tealSoft),
        `${theme.name} --teal-text on --teal-soft`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(tealText, tealHover),
        `${theme.name} --teal-text on --teal-hover`,
      ).toBeGreaterThanOrEqual(4.5);

      const amber = requireToken(theme.tokens, "--amber");
      const changeSoft = requireToken(theme.tokens, "--change-soft");
      const bgInset = requireToken(theme.tokens, "--bg-inset");
      const detourBg = compositeOver(changeSoft, bgInset);
      expect(
        contrastRatio(amber, detourBg),
        `${theme.name} .ws-prism-badge.is-detour`,
      ).toBeGreaterThanOrEqual(4.5);
    });

    it(`meets SC 1.4.3 (>= 4.50:1) for --text-placeholder on --bg-panel and --bg-inset in ${theme.name} theme`, () => {
      const placeholder = requireToken(theme.tokens, "--text-placeholder");
      const bgPanel = requireToken(theme.tokens, "--bg-panel");
      const bgInset = requireToken(theme.tokens, "--bg-inset");

      expect(
        contrastRatio(placeholder, bgPanel),
        `${theme.name} --text-placeholder on --bg-panel`,
      ).toBeGreaterThanOrEqual(5.4);
      expect(
        contrastRatio(placeholder, bgInset),
        `${theme.name} --text-placeholder on --bg-inset`,
      ).toBeGreaterThanOrEqual(5.4);
    });

    it(`meets SC 1.4.11 (>= 3.00:1) for segmented toggle --border-control and --accent on --bg-elev in ${theme.name} theme`, () => {
      const borderControl = requireToken(theme.tokens, "--border-control");
      const accent = requireToken(theme.tokens, "--accent");
      const accentSoft = requireToken(theme.tokens, "--accent-soft");
      const bgElev = requireToken(theme.tokens, "--bg-elev");
      const compositedActiveBg = compositeOver(accentSoft, bgElev);

      expect(
        contrastRatio(borderControl, bgElev),
        `${theme.name} .ws-seg --border-control vs --bg-elev`,
      ).toBeGreaterThanOrEqual(3.0);
      expect(
        contrastRatio(accent, bgElev),
        `${theme.name} .ws-seg-btn.active --accent vs --bg-elev`,
      ).toBeGreaterThanOrEqual(3.0);
      expect(
        contrastRatio(accent, compositedActiveBg),
        `${theme.name} .ws-seg-btn.active --accent vs composited --accent-soft`,
      ).toBeGreaterThanOrEqual(3.0);
    });

    it(`meets SC 1.4.3 (>= 4.50:1) for --text-accent links across all surfaces in ${theme.name} theme`, () => {
      const textAccent = requireToken(theme.tokens, "--text-accent");

      for (const surfaceName of surfaceNames) {
        const surface = requireToken(theme.tokens, surfaceName);
        expect(
          contrastRatio(textAccent, surface),
          `${theme.name} --text-accent vs ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it("uses var(--border-control) for default SVG map node strokes and includes companion focus/heading/placeholder/seg rules", () => {
    expect(nodeStroke("checkpoint", "upcoming")).toBe("var(--border-control)");
    expect(STYLES_CSS).toContain(".scrollable-region:focus-visible");
    expect(STYLES_CSS).toContain(".panel-head h2");
    expect(STYLES_CSS).toContain(".ws-map-panel .panel-head h2");
    expect(STYLES_CSS).toContain('.ws-pan-svg [data-map-node="true"] rect[role="button"]:focus-visible');
    expect(STYLES_CSS).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color:\s*var\(--text-placeholder\);[^}]*opacity:\s*1;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.ws-seg\s*\{[^}]*border:\s*1px solid var\(--border-control\);/,
    );
    expect(STYLES_CSS).toMatch(
      /\.ws-seg-btn\s*\{[^}]*border:\s*1px solid transparent;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.ws-seg-btn\.active\s*\{[^}]*border-color:\s*var\(--accent\);[^}]*font-weight:\s*600;/,
    );
    expect(STYLES_CSS).toMatch(/(?:^|\n)a\s*\{[^}]*color:\s*var\(--text-accent\);/);
    expect(STYLES_CSS).toMatch(
      /\.footer-links a:hover,\s*\.footer-links a:focus-visible\s*\{[^}]*color:\s*var\(--text-accent\);/,
    );
  });
});
