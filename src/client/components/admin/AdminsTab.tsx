import type { FormEvent, ReactElement } from "react";
import type { AdminAllowRow } from "./types.js";

export interface AdminsTabProps {
  readonly admins: readonly AdminAllowRow[];
  readonly newAdminProv: string;
  readonly newAdminId: string;
  readonly onChangeProvider: (value: string) => void;
  readonly onChangeProviderUserId: (value: string) => void;
  readonly onAddAdmin: (e: FormEvent) => void;
}

/**
 * Admin Allowlist management tab.
 */
export function AdminsTab({
  admins,
  newAdminProv,
  newAdminId,
  onChangeProvider,
  onChangeProviderUserId,
  onAddAdmin,
}: AdminsTabProps): ReactElement {
  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onAddAdmin}>
        <div className="compose-row">
          <input
            type="text"
            className="text-input"
            value={newAdminProv}
            onChange={(e) => onChangeProvider(e.target.value)}
            placeholder="provider"
          />
          <input
            type="text"
            className="text-input"
            value={newAdminId}
            onChange={(e) => onChangeProviderUserId(e.target.value)}
            placeholder="provider_user_id"
          />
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
