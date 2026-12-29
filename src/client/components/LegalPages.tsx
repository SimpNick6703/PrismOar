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
        <span className="eyebrow">Static Policy · Effective 2026-12-30</span>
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
        <h2>Document Intelligence, Speech, Custom OTLP &amp; Browser Storage</h2>
        <ul>
          <li>
            Document Intelligence uploads (PDF, PNG, and JPEG) are forwarded transiently to Sarvam
            Document AI (up to 20 MB; PDFs longer than 20 pages are trimmed client-side to pages
            1-20 before upload) or a user-provided Azure Document Intelligence endpoint (up to 10 MB)
            for text extraction. Extracted text is attached to a chat turn only when you choose
            Attach to Chat (up to 64,000 characters). Per-tab Azure BYOK endpoint and API key values
            live only in browser sessionStorage and clear on tab close.
          </li>
          <li>
            Platform (system) OTLP tracing defaults to full secret-redacted turn traces (model,
            tokens, routing, system prompt, user input, and assistant reply) until you opt out or
            uncheck specific fields in Settings. Users may also configure one personal HTTPS OTLP
            observability destination receiving their own input, assistant reply, and GenAI
            metadata by default — PrismOar system prompts are never sent to personal destinations.
            Any authorization header is stored write-only with AES-256-GCM encryption in D1.
          </li>
          <li>
            Bulbul TTS speech synthesis (POST /api/tts) forwards up to 2,000 characters of
            assistant text per request to Sarvam TTS. Voice, language, reading mode, and pace
            preferences are saved locally in browser localStorage under prismoar.ttsPrefs;
            workspace map orientation and pane sizes are saved under prismoar.mapOrientation and
            prismoar.paneSizes.
          </li>
        </ul>
        <h2>Retention &amp; Audit Logs</h2>
        <ul>
          <li>
            Active learning threads remain visible on a 30-day sliding window from last activity.
            Expired threads are hidden from active views after 30 days. When WAL archive sync is
            disabled by default, expired threads are physically deleted from D1 in bounded hourly
            batches. When WAL archive sync is enabled, physical deletion waits until WAL archive
            sync completes.
          </li>
          <li>
            On-demand Git exports store temporary snapshots in Cloudflare Artifacts with read-only
            clone tokens that expire 24 hours after creation. Hourly maintenance marks D1
            exported_repos records as expired after 24 hours without deleting Cloudflare Artifacts
            repositories.
          </li>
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
        <li>
          Exported Git bundles are restricted to UTF-8 text and documentation files (.md, .json,
          .txt, .log, .diff).
        </li>
        <li>
          Unsupported binary uploads, scripts, archives, and automated abuse traffic are blocked,
          and binary payloads are disallowed in exported Git bundles. Document Intelligence accepts
          PDF, PNG, and JPEG uploads up to 20 MB for Sarvam and 10 MB for Azure.
        </li>
        <li>
          Exported Git snapshots are temporary Cloudflare Artifacts repositories with 24-hour
          read-only clone tokens and are not permanent hosting.
        </li>
      </ul>
      <h2>Hosted Credits &amp; BYOK</h2>
      <p>
        Hosted credit budgets reset daily and may expire per operator settings in the Admin
        Console. Users supplying their own API key bypass hosted credit limits.
      </p>
    </article>
  );
}
