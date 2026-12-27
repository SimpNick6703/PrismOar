import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { parseCartridgeBundle } from "../shared/runtime-guards.js";

export interface StarterManifestEntry {
  readonly id: string;
  readonly title: string;
  readonly mode: CartridgeBundle["mode"];
  readonly path: string;
}

export const STARTER_MANIFEST: readonly StarterManifestEntry[] = [
  {
    id: "starter-outage-root-cause-lab",
    title: "Outage Root-Cause Lab",
    mode: "diagnose",
    path: "/starters/outage-root-cause-lab.json",
  },
  {
    id: "starter-system-design-tradeoffs",
    title: "System Design Tradeoff Graph",
    mode: "guided_chat",
    path: "/starters/system-design-tradeoffs.json",
  },
  {
    id: "starter-auth-edge-security",
    title: "Auth & Edge Security Walkthrough",
    mode: "quest",
    path: "/starters/auth-edge-security.json",
  },
];

export const STARTER_PATHS: readonly string[] = STARTER_MANIFEST.map((entry) => entry.path);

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
