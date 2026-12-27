import type { FormEvent, ReactElement } from "react";
import type { AuthProviderInfo } from "../AuthPopover.js";
import { FormField } from "../FormField.js";
import type { AdminAllowRow } from "./types.js";

const FALLBACK_OAUTH_PROVIDERS: readonly AuthProviderInfo[] = [
  { id: "discord", displayName: "Discord", iconKey: "discord" },
  { id: "github", displayName: "GitHub", iconKey: "github" },
];

export interface AdminsTabProps {
  readonly admins: readonly AdminAllowRow[];
  readonly provider: string;
  readonly providerUserId: string;
  readonly removingKey: string | null;
  readonly configuredProviders?: readonly AuthProviderInfo[];
  readonly onProviderChange: (value: string) => void;
  readonly onProviderUserIdChange: (value: string) => void;
  readonly onAddAdmin: (e: FormEvent) => void;
  readonly onRemoveAdmin: (provider: string, providerUserId: string) => void;
}

function buildProviderOptions(
  configuredProviders: readonly AuthProviderInfo[],
  selectedProvider: string,
): readonly { readonly id: string; readonly label: string }[] {
  const base = configuredProviders.length > 0 ? configuredProviders : FALLBACK_OAUTH_PROVIDERS;
  const seen = new Set<string>();
  const options: Array<{ readonly id: string; readonly label: string }> = [];
  for (const item of base) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      options.push({ id: item.id, label: `${item.displayName} (${item.id})` });
    }
  }
  const trimmed = selectedProvider.trim();
  if (trimmed.length > 0 && !seen.has(trimmed)) {
    options.push({ id: trimmed, label: trimmed });
  }
  return options;
}

export function AdminsTab({
  admins,
  provider,
  providerUserId,
  removingKey,
  configuredProviders = [],
  onProviderChange,
  onProviderUserIdChange,
  onAddAdmin,
  onRemoveAdmin,
}: AdminsTabProps): ReactElement {
  const isLastAdmin = admins.length <= 1;
  const providerOptions = buildProviderOptions(configuredProviders, provider);

  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onAddAdmin}>
        <div className="compose-row">
          <FormField label="OAuth provider">
            {({ id }) => (
              <select
                id={id}
                className="text-input"
                value={provider}
                onChange={(e) => onProviderChange(e.target.value)}
              >
                {providerOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Provider user ID">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                value={providerUserId}
                onChange={(e) => onProviderUserIdChange(e.target.value)}
                placeholder="provider_user_id"
              />
            )}
          </FormField>
          <button type="submit" className="btn btn-sm btn-primary">
            Add Admin
          </button>
        </div>
        {admins.map((a) => {
          const entryKey = `${a.provider}:${a.provider_user_id}`;
          const isRemoving = removingKey === entryKey;
          const disabled = isLastAdmin || isRemoving;
          const ariaLabel = isLastAdmin
            ? `Remove ${entryKey} (cannot remove the last remaining admin)`
            : `Remove ${entryKey}`;
          return (
            <div key={entryKey} className="list-row">
              <span>
                <code>{a.provider}</code> · {a.provider_user_id}
              </span>
              <span className="list-row-actions">
                {a.note !== null && a.note.length > 0 && (
                  <span className="starter-meta">{a.note}</span>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={disabled}
                  aria-label={ariaLabel}
                  title={
                    isLastAdmin
                      ? "At least one admin must remain in the allowlist."
                      : `Remove admin ${entryKey}`
                  }
                  onClick={() => onRemoveAdmin(a.provider, a.provider_user_id)}
                >
                  {isRemoving ? "Removing..." : "Remove"}
                </button>
              </span>
            </div>
          );
        })}
      </form>
    </div>
  );
}
