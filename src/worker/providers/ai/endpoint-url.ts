import { assertSafeHttpsUrl } from "../../security.js";

/**
 * Joins a validated HTTPS base URL with a relative API path onto `safeBase.pathname`
 * without double slashes, preserving query parameters and stripping fragments.
 *
 * Example:
 * ```ts
 * buildEndpointUrl("https://api.example.com/v1?api-version=2024", "/models");
 * // "https://api.example.com/v1/models?api-version=2024"
 * ```
 */
export function buildEndpointUrl(baseUrl: string, path: string): string {
  const safeBase = assertSafeHttpsUrl(baseUrl.trim());
  const cleanedPath = path.replace(/^\/+/, "");
  const normalizedPath = cleanedPath.length > 0 ? `/${cleanedPath}` : "";
  const basePathname = safeBase.pathname.replace(/\/+$/, "");
  safeBase.pathname = `${basePathname}${normalizedPath}` || "/";
  safeBase.hash = "";
  return safeBase.toString();
}
