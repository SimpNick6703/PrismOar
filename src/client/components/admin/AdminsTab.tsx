import type { FormEvent, ReactElement } from "react";
import { FormField } from "../FormField.js";
import type { AdminAllowRow } from "./types.js";

interface AdminsTabProps {
  readonly admins: readonly AdminAllowRow[];
  readonly provider: string;
  readonly providerUserId: string;
  readonly removingKey: string | null;
  readonly onProviderChange: (value: string) => void;
  readonly onProviderUserIdChange: (value: string) => void;
  readonly onAddAdmin: (e: FormEvent) => void;
  readonly onRemoveAdmin: (provider: string, providerUserId: string) => void;
}

export function AdminsTab({
  admins,
  provider,
  providerUserId,
  removingKey,
  onProviderChange,
  onProviderUserIdChange,
  onAddAdmin,
  onRemoveAdmin,
}: AdminsTabProps): ReactElement {
  const isLastAdmin = admins.length <= 1;

  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onAddAdmin}>
        <div className="compose-row">
          <FormField label="OAuth provider">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                value={provider}
                onChange={(e) => onProviderChange(e.target.value)}
                placeholder="provider"
              />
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
