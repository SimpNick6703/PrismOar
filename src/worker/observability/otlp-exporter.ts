import { isReservedOutboundHeader, safeFetch } from "../outbound-fetch.js";
import { redactObject } from "../security.js";

const EXPORT_TIMEOUT_MS = 3_000;
const ABSOLUTE_MAX_DESTINATIONS = 5;

export interface OtlpAttribute {
  readonly key: string;
  readonly value: {
    readonly stringValue?: string;
    readonly intValue?: string;
    readonly boolValue?: boolean;
  };
}

export interface OtlpSpanInput {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly requestId: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly resourceAttributes?: Readonly<Record<string, unknown>> | undefined;
}

export interface OtlpTracePayload {
  readonly resourceSpans: ReadonlyArray<{
    readonly resource: { readonly attributes: readonly OtlpAttribute[] };
    readonly scopeSpans: ReadonlyArray<{
      readonly scope: { readonly name: string; readonly version: string };
      readonly spans: ReadonlyArray<{
        readonly traceId: string;
        readonly spanId: string;
        readonly parentSpanId?: string;
        readonly name: string;
        readonly startTimeUnixNano: string;
        readonly endTimeUnixNano: string;
        readonly attributes: readonly OtlpAttribute[];
      }>;
    }>;
  }>;
}

export interface OtlpDestinationConfig {
  readonly id: string;
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly authHeaderValue?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export interface OtlpExportResult {
  readonly destinationId: string;
  readonly ok: boolean;
  readonly statusCode?: number | undefined;
  readonly error?: string | undefined;
}

function toAttributes(record: Readonly<Record<string, unknown>>): OtlpAttribute[] {
  const safe = redactObject(record);
  const attrs: OtlpAttribute[] = [];
  for (const [key, value] of Object.entries(safe)) {
    if (typeof value === "string") {
      attrs.push({ key, value: { stringValue: value } });
    } else if (typeof value === "boolean") {
      attrs.push({ key, value: { boolValue: value } });
    } else if (typeof value === "number" && Number.isFinite(value)) {
      attrs.push({ key, value: { intValue: String(Math.trunc(value)) } });
    }
  }
  return attrs;
}

/**
 * Builds an OTLP/HTTP JSON trace payload with redacted attributes and request correlation.
 *
 * Example:
 * ```ts
 * const payload = buildOtlpTracePayload({ traceId, spanId, name: "prismoar.turn", ... });
 * ```
 */
export function buildOtlpTracePayload(span: OtlpSpanInput): OtlpTracePayload {
  const mergedSpanAttrs: Record<string, unknown> = {
    "prismoar.request_id": span.requestId,
    ...span.attributes,
  };
  const resourceAttrs: Record<string, unknown> = {
    "service.name": "prismoar",
    ...(span.resourceAttributes ?? {}),
  };

  return {
    resourceSpans: [
      {
        resource: { attributes: toAttributes(resourceAttrs) },
        scopeSpans: [
          {
            scope: { name: "prismoar.worker", version: "0.1.0" },
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
                name: span.name,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: toAttributes(mergedSpanAttrs),
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Exports a trace payload concurrently to enabled OTLP/HTTP JSON destinations.
 * Enforces SSRF guards, 3s per-destination timeouts, redirect: "manual", and failure isolation.
 *
 * Example:
 * ```ts
 * const results = await exportToDestinations(destinations, payload, 3);
 * ```
 */
export async function exportToDestinations(
  destinations: readonly OtlpDestinationConfig[],
  payload: OtlpTracePayload,
  maxActive = 3,
  fetchImpl: typeof fetch = fetch,
): Promise<OtlpExportResult[]> {
  const cap = Math.max(0, Math.min(ABSOLUTE_MAX_DESTINATIONS, Math.floor(maxActive)));
  const selected = destinations.slice(0, cap);
  const body = JSON.stringify(payload);

  const settled = await Promise.allSettled(
    selected.map(async (dest): Promise<OtlpExportResult> => {
      try {
        const headers = new Headers();
        if (dest.headers !== undefined) {
          for (const [key, value] of Object.entries(dest.headers)) {
            if (!isReservedOutboundHeader(key)) {
              headers.set(key, value);
            }
          }
        }
        headers.set("Content-Type", "application/json");
        if (dest.authHeaderValue !== undefined && dest.authHeaderValue.length > 0) {
          const authName = (dest.authHeaderName || "Authorization").trim();
          if (authName.length > 0 && !isReservedOutboundHeader(authName)) {
            headers.set(authName, dest.authHeaderValue);
          }
        }
        return await safeFetch(
          dest.endpointUrl,
          {
            method: "POST",
            headers,
            body,
            timeoutMs: EXPORT_TIMEOUT_MS,
            fetchImpl,
          },
          (response): OtlpExportResult => {
            if (!response.ok) {
              return {
                destinationId: dest.id,
                ok: false,
                statusCode: response.status,
                error: `HTTP ${response.status}`,
              };
            }
            return {
              destinationId: dest.id,
              ok: true,
              statusCode: response.status,
            };
          },
        );
      } catch (err: unknown) {
        return {
          destinationId: dest.id,
          ok: false,
          error: err instanceof Error ? err.message : "Export failed",
        };
      }
    }),
  );

  return settled.map((item, idx) => {
    if (item.status === "fulfilled") {
      return item.value;
    }
    return {
      destinationId: selected[idx]?.id ?? "unknown",
      ok: false,
      error: "Unexpected export rejection",
    };
  });
}
