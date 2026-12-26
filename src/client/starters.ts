import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { parseCartridgeBundle } from "../shared/runtime-guards.js";

export const STARTER_PATHS: readonly string[] = [
  "/starters/outage-root-cause-lab.json",
  "/starters/system-design-tradeoffs.json",
  "/starters/auth-edge-security.json",
];

/**
 * Fetches and validates all starter cartridge bundles from static JSON assets.
 * Throws a descriptive Error if any fetch fails or fails runtime validation.
 */
export async function fetchStarterBundles(
  paths: readonly string[] = STARTER_PATHS,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly CartridgeBundle[]> {
  return Promise.all(
    paths.map(async (url) => {
      const res = await fetchImpl(url);
      if (!res.ok) {
        throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
      }
      const raw: unknown = await res.json();
      const parsed = parseCartridgeBundle(raw);
      if (parsed === null) {
        throw new Error(`Invalid starter bundle at ${url}`);
      }
      return parsed;
    }),
  );
}

/**
 * Converts an unknown starter-loading failure into a non-empty user-facing error message.
 */
export function formatStarterLoadError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  return "Unable to load starter bundles.";
}
