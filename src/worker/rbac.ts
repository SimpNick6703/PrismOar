export type AppRole = "admin" | "user";
export type PreviewRole = "user" | null;

/**
 * Computes effective authorization role server-side.
 * Admins viewing as user are genuinely downgraded to "user"; a user can never elevate.
 *
 * Example:
 * ```ts
 * computeEffectiveRole("admin", "user"); // "user"
 * ```
 */
export function computeEffectiveRole(actualRole: AppRole, previewRole: PreviewRole): AppRole {
  if (actualRole === "admin" && previewRole === "user") {
    return "user";
  }
  return actualRole;
}
