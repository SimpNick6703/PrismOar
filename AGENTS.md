# PrismOar Agent Guidelines

This file defines mandatory engineering guardrails, design guidelines, and visual verification rules for all automated and human contributors working in the PrismOar repository.

---

## Engineering Guardrails

### Type Safety & Python Parity
- Enforce strict TypeScript across `tsconfig.json`, `tsconfig.worker.json`, and `tsconfig.test.json`: zero `any` and zero unnecessary non-null assertions (`!`).
- Maintain strict Python parity under `tools/prism_tools/**`: `mypy --strict`, zero `Any`, `ruff`, and `pytest`.
- Keep shared schema, validation, and credit logic in `src/shared/**` and `tools/prism_tools/**` in parity.

### Zero-Emoji Policy
- Strictly zero emojis across source code, comments, documentation, UI copy, generated thread titles, commit messages, and PR titles/descriptions.

### Content Security Policy (CSP) & Security Invariants
- Enforce strict CSP: zero executable inline scripts and zero inline styles.
- Validate CSRF and Origin on all mutating routes (`requireCsrf` / `verifyCsrfAndOrigin`).
- Enforce server-side `effectiveRole === "admin"` on admin routes so `"View As User"` sessions receive HTTP `403` (only `/api/admin/view-as/exit` checks `actualRole`).
- Keep secrets write-only (encrypted via AES-256-GCM with AAD; return `last4` hints or `hasAuth: boolean` only) and redact sensitive fields via `redactObject` before logging or storing in `ApiEnvelope`, `audit_logs`, or OTLP attributes.
- Sanitize FTS5 queries with `sanitizeFtsQuery` before executing `MATCH`.
- **Do NOT modify `buildAuthorizationUrl` in `src/worker/providers/auth/registry.ts`** (`http://localhost` OAuth redirects must stay as-is).

### Cloudflare Workers Free Limits
- Stay strictly within Cloudflare Workers Free limits: `10 ms` CPU time per invocation, `50` subrequests per invocation, and bounded D1 queries (explicit `LIMIT` clauses and parameterized `.bind(...)`).
- Keep `workers_dev: false`, `preview_urls: false`, and `run_worker_first: ["/api/*", "/auth/*"]` in `wrangler.jsonc`.
- Validate outbound `fetch` URLs in `src/worker/**` with `assertSafeHttpsUrl`, send `User-Agent: PrismOar/1.0`, set `redirect: "manual"`, and attach `AbortSignal.timeout(...)`.

### TDD Workflow & Shared Schema Parity
- Follow a TDD workflow: write failing tests first for bug fixes, boundary conditions, and state transitions, then implement minimal targeted diffs.
- Keep TypeScript and Python shared schema validation synchronized against `tests/fixtures/schema-cases.json`.
- Before finishing any change, run `npm run typecheck`, `npm test`, and `npm run build` (and when editing `tools/`, run `pytest`, `mypy --strict prism_tools tests`, and `ruff check .` in `tools/`).

### UI, Time Formatting & Public Repo Hygiene
- Support both dark (`data-theme="dark"`) and soft light (`data-theme="light"`) themes with WCAG 2.2 AA contrast, keyboard navigation, and zero horizontal overflow at `390x844`.
- Format displayed timestamps in the viewer's local system timezone via `src/shared/format-time.ts` (`Intl.DateTimeFormat(undefined, ...)`). Never hardcode `UTC`, `Asia/Kolkata`, or `+05:30` in UI output.
- Maintain UTF-8 safety, clean repo hygiene (never commit secrets, `.env`, or `.dev.vars`), and keep `README.md`, `docs/DESIGN.md`, `public/llms.md`, `public/_headers`, `public/robots.txt`, and `public/sitemap.xml` synchronized with live routes.
- Target pull requests to base branch `staging`.

---

## Design Guidelines & Visual Verification

These guidelines are kept in sync with `docs/DESIGN.md` (Section 9) and verified by `tests/shared/docs-drift.test.ts`.

### Corner Radius and Shapes
1. Use different corner radii for components of different sizes.
2. Adjust inner corner radii based on the outer corner radius and spacing.
3. Do not make all buttons and tags pill-shaped.
4. Keep the corner radius consistent for components of the same type.

### Spacing and White Space
5. Prioritize pixel spacings: `4`, `8`, `12`, `16`, `24`, `32`, `48`.
6. Spacing within a group must be smaller than spacing between groups.
7. Text must not sit flush against card edges.
8. Avoid large areas of pointless white space.

### Alignment and Layout
9. Strictly align headings, body text, icons, and buttons.
10. Standardize icon size, stroke weight, and text spacing.
11. Use indentation to distinguish menu levels.
12. Do not force all content into equal-sized cards.

### Typography and Information Hierarchy
13. Every section needs a clear visual focal point.
14. Avoid bolding all text at once.
15. Secondary text should be de-emphasized while remaining readable (WCAG AA).
16. Highlight key numbers and align numbers consistently.

### Color and Decoration
17. Do not default to blue-purple gradients or glow effects.
18. Do not give every icon a colored background.
19. Reduce nested cards and redundant borders.
20. Keep shadows soft and natural; avoid heavy shadows.
21. Do not rely on color alone to distinguish different states.

### Product Identity
22. Avoid cookie-cutter homepage templates.
23. Choose a design style grounded in PrismOar's engineering-blueprint purpose.
24. Use real content; never fabricate data or features.
25. Keep brand, typography, and interaction style consistent across dark and light themes.

### Mandatory Visual Verification Before Delivery
Before marking any UI or CSS PR complete, open a real browser and capture screenshots across desktop (`1440x900`), tablet (`768x1024`), and phone (`390x844`) in both dark and light themes. Inspect every viewport for corner radius, spacing, alignment, visual focal points, decoration, information density, color/contrast, multi-screen adaptation, and product identity. Fix any defects found and re-capture to confirm before finishing.
