import type { ApiEnvelope } from "../../shared/api-envelope.js";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { formatLocalTime } from "../../shared/format-time.js";
import type { RecentPathSummary } from "../components/BlueprintLanding.js";

export interface HealthState {
  readonly status: "loading" | "ok" | "error";
  readonly requestId: string | null;
  readonly checkedAt: string | null;
}

export interface AuthProviderInfo {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey: string;
}

export interface MePayload {
  readonly user: {
    readonly id: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
  readonly actualRole: "admin" | "user";
  readonly effectiveRole: "admin" | "user";
  readonly previewRole: "user" | null;
  readonly features?: {
    readonly userAuditLogEnabled?: boolean;
  };
}

export interface AuthBootstrapResult {
  readonly providers: readonly AuthProviderInfo[];
  readonly me: MePayload | null;
  readonly recentPaths: readonly RecentPathSummary[];
}

export const STARTER_PATHS: readonly string[] = [
  "/starters/outage-root-cause-lab.json",
  "/starters/system-design-tradeoffs.json",
  "/starters/auth-edge-security.json",
];

/**
 * Fetches all static starter cartridge bundles from public/starters.
 */
export async function fetchStarterBundles(
  fetchImpl: typeof fetch = fetch,
): Promise<readonly CartridgeBundle[]> {
  return Promise.all(
    STARTER_PATHS.map(async (url) => {
      const res = await fetchImpl(url);
      if (!res.ok) {
        throw new Error(`Failed to fetch ${url}`);
      }
      return (await res.json()) as CartridgeBundle;
    }),
  );
}

/**
 * Loads OAuth providers, active session (/api/me), and recent user threads.
 */
export async function fetchAuthBootstrap(
  fetchImpl: typeof fetch = fetch,
): Promise<AuthBootstrapResult> {
  const [provRes, meRes] = await Promise.all([
    fetchImpl("/auth/providers"),
    fetchImpl("/api/me"),
  ]);

  let providers: readonly AuthProviderInfo[] = [];
  if (provRes.ok) {
    const provEnv = (await provRes.json()) as ApiEnvelope<readonly AuthProviderInfo[]>;
    if (provEnv.success && provEnv.data !== null) {
      providers = provEnv.data;
    }
  }

  let me: MePayload | null = null;
  let recentPaths: readonly RecentPathSummary[] = [];
  if (meRes.ok) {
    const meEnv = (await meRes.json()) as ApiEnvelope<MePayload>;
    me = meEnv.success ? meEnv.data : null;
    if (me !== null) {
      const thrRes = await fetchImpl("/api/threads?limit=6");
      if (thrRes.ok) {
        const thrEnv = (await thrRes.json()) as ApiEnvelope<readonly RecentPathSummary[]>;
        if (thrEnv.success && thrEnv.data !== null) {
          recentPaths = thrEnv.data;
        }
      }
    }
  }

  return { providers, me, recentPaths };
}

/**
 * Probes /api/health and formats the check timestamp in viewer-local time.
 */
export async function fetchHealthStatus(
  fetchImpl: typeof fetch = fetch,
): Promise<HealthState> {
  try {
    const res = await fetchImpl("/api/health");
    const envelope = (await res.json()) as ApiEnvelope<{ readonly status: "ok" }>;
    return {
      status: res.ok && envelope.success ? "ok" : "error",
      requestId: envelope.requestId,
      checkedAt: formatLocalTime(envelope.timestamp),
    };
  } catch {
    return {
      status: "error",
      requestId: null,
      checkedAt: formatLocalTime(Date.now()),
    };
  }
}
