import type { FormEvent, ReactElement } from "react";
import type { SecretRow, SettingRow } from "./types.js";

export interface SettingsSecretsTabProps {
  readonly mode: "settings" | "secrets";
  readonly settings: readonly SettingRow[];
  readonly secrets: readonly SecretRow[];
  readonly secretKey: string;
  readonly secretVal: string;
  readonly onUpdateSetting: (key: string, rawJson: string) => void;
  readonly onChangeSecretKey: (value: string) => void;
  readonly onChangeSecretVal: (value: string) => void;
  readonly onUpsertSecret: (e: FormEvent) => void;
}

/**
 * Admin Settings & Write-Only Secrets tab views.
 */
export function SettingsSecretsTab({
  mode,
  settings,
  secrets,
  secretKey,
  secretVal,
  onUpdateSetting,
  onChangeSecretKey,
  onChangeSecretVal,
  onUpsertSecret,
}: SettingsSecretsTabProps): ReactElement {
  if (mode === "settings") {
    return (
      <div className="panel">
        <div className="panel-body">
          {settings.map((s) => (
            <div key={s.key} className="list-row">
              <div>
                <code>{s.key}</code>
                <div className="starter-meta">{s.description ?? ""}</div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const nextVal = window.prompt(`JSON value for ${s.key}`, s.value_json);
                  if (nextVal !== null) onUpdateSetting(s.key, nextVal);
                }}
              >
                Edit ({s.value_json})
              </button>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onUpsertSecret}>
        <div className="compose-row">
          <input
            type="text"
            className="text-input"
            placeholder="Secret key"
            value={secretKey}
            onChange={(e) => onChangeSecretKey(e.target.value)}
          />
          <input
            type="password"
            className="text-input"
            placeholder="Secret value (write-only)"
            value={secretVal}
            onChange={(e) => onChangeSecretVal(e.target.value)}
          />
          <button type="submit" className="btn btn-sm btn-primary">
            Save
          </button>
        </div>
        {secrets.map((sec) => (
          <div key={sec.key} className="list-row">
            <span>
              <code>{sec.key}</code> · hint: {sec.last4 ? `****${sec.last4}` : "(set)"}
            </span>
            <span className="tile-tag">{sec.protected ? "protected" : "editable"}</span>
          </div>
        ))}
      </form>
    </div>
  );
}
