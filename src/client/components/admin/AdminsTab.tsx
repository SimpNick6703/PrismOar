import type { FormEvent, ReactElement } from "react";
import { FormField } from "../FormField.js";
import type { AdminAllowRow } from "./types.js";

interface AdminsTabProps {
  readonly admins: readonly AdminAllowRow[];
  readonly provider: string;
  readonly providerUserId: string;
  readonly onProviderChange: (value: string) => void;
  readonly onProviderUserIdChange: (value: string) => void;
  readonly onAddAdmin: (e: FormEvent) => void;
}

export function AdminsTab({
  admins,
  provider,
  providerUserId,
  onProviderChange,
  onProviderUserIdChange,
  onAddAdmin,
}: AdminsTabProps): ReactElement {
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
        {admins.map((a) => (
          <div key={`${a.provider}-${a.provider_user_id}`} className="list-row">
            <span>
              <code>{a.provider}</code> · {a.provider_user_id}
            </span>
            <span className="starter-meta">{a.note ?? ""}</span>
          </div>
        ))}
      </form>
    </div>
  );
}
