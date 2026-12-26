import { assertSafeHttpsUrl } from "../security.js";

const DEFAULT_USER_AGENT = "PrismOar/1.0";
const DEFAULT_TIMEOUT_MS = 5_000;

export interface WalOutboxRow {
  readonly seq: number;
  readonly tableName: string;
  readonly rowPk: string;
  readonly op: "UPSERT" | "DELETE";
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface ArchivePushResult {
  readonly ok: boolean;
  readonly syncedUpToSeq?: number | undefined;
  readonly error?: string | undefined;
}

export interface ArchiveSink {
  pushBatch(rows: readonly WalOutboxRow[]): Promise<ArchivePushResult>;
}

/**
 * No-op sink used when postgres_sync.mode is set to "disabled".
 */
export class DisabledArchiveSink implements ArchiveSink {
  async pushBatch(_rows: readonly WalOutboxRow[]): Promise<ArchivePushResult> {
    return { ok: true, syncedUpToSeq: undefined };
  }
}

export interface PostgresHttpSinkConfig {
  readonly endpointUrl: string;
  readonly authToken?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * HTTPS ArchiveSink pushing WAL outbox batches with SSRF checks, User-Agent,
 * redirect: "manual", and outage isolation.
 */
export class PostgresHttpSink implements ArchiveSink {
  private readonly config: PostgresHttpSinkConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: PostgresHttpSinkConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  async pushBatch(rows: readonly WalOutboxRow[]): Promise<ArchivePushResult> {
    if (rows.length === 0) {
      return { ok: true, syncedUpToSeq: undefined };
    }
    const authToken = this.config.authToken?.trim() ?? "";
    if (authToken.length === 0) {
      return {
        ok: false,
        error: "Archive sink auth token is required.",
      };
    }
    try {
      const safeUrl = assertSafeHttpsUrl(this.config.endpointUrl).toString();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
        Authorization: `Bearer ${authToken}`,
      };
      const response = await this.fetchImpl(safeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ rows }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          ok: false,
          error: `Archive sink returned HTTP ${response.status}.`,
        };
      }
      const lastRow = rows[rows.length - 1];
      return {
        ok: true,
        syncedUpToSeq: lastRow?.seq,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Archive sink request failed.",
      };
    }
  }
}
