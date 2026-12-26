import type { ReactElement } from "react";

interface LegalPageProps {
  readonly kind: "privacy" | "terms";
}

/**
 * Static privacy policy and terms of service views served with zero Worker CPU.
 *
 * Example:
 * ```tsx
 * <LegalPages kind="privacy" />
 * ```
 */
export function LegalPages({ kind }: LegalPageProps): ReactElement {
  if (kind === "privacy") {
    return (
      <article className="legal-card">
        <span className="eyebrow">Static Policy · Effective 2026-12-26</span>
        <h1>Privacy Policy</h1>
        <p>
          PrismOar minimizes stored data and separates operational history from exported
          document snapshots. Source code and issue reporting are available at{" "}
          <a href="https://github.com/SimpNick6703/PrismOar" rel="noreferrer" target="_blank">
            github.com/SimpNick6703/PrismOar
          </a>
          .
        </p>
        <h2>Authentication &amp; Accounts</h2>
        <p>
          Sign-in uses pluggable OAuth2/OIDC providers (Discord and GitHub built in).
          Vendor access tokens are discarded after retrieving profile identifiers; browser
          sessions rely on revocable HttpOnly __Host-session cookies.
        </p>
        <h2>API Keys &amp; Moderation</h2>
        <ul>
          <li>Unsaved BYOK keys live only in per-tab sessionStorage and clear on tab close.</li>
          <li>Opt-in saved keys are AES-256-GCM encrypted in D1 with a 15-day TTL.</li>
          <li>
            Input moderation is opted in by default using the operator-configured moderation
            endpoint; users can opt out in settings.
          </li>
        </ul>
        <h2>Retention &amp; Audit Logs</h2>
        <ul>
          <li>
            Active learning threads remain visible on a 30-day sliding window from last activity.
            Expired threads are hidden from active views after 30 days and physically deleted
            from D1 only when WAL archive sync is enabled and completes.
          </li>
          <li>On-demand Git exports expire 24 hours after creation.</li>
          <li>
            Append-only audit logs record durable configuration and account mutations without
            plaintext secrets.
          </li>
        </ul>
      </article>
    );
  }

  return (
    <article className="legal-card">
      <span className="eyebrow">Static Terms · Effective 2026-12-26</span>
      <h1>Terms of Service</h1>
      <p>
        PrismOar is provided under the MIT License for skill learning, architectural exploration,
        and portable text/document snapshots. Source code and license terms are published at{" "}
        <a href="https://github.com/SimpNick6703/PrismOar" rel="noreferrer" target="_blank">
          github.com/SimpNick6703/PrismOar
        </a>
        .
      </p>
      <h2>Acceptable Use</h2>
      <ul>
        <li>Exported bundles are restricted to UTF-8 text and documentation files (.md, .json, .txt, .log, .diff).</li>
        <li>Binary payloads, scripts, archives, and automated abuse traffic are blocked.</li>
        <li>Exported Git repositories are temporary (24-hour fixed TTL) and not permanent hosting.</li>
      </ul>
      <h2>Hosted Credits &amp; BYOK</h2>
      <p>
        Hosted credit budgets reset daily and may expire per operator settings in the Admin
        Console. Users supplying their own API key bypass hosted credit limits.
      </p>
    </article>
  );
}
