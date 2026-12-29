import type { FormEvent, ReactElement } from "react";
import { FormField } from "../FormField.js";
import type { SecretRow, SettingRow } from "./types.js";

interface SettingsSecretsTabProps {
  readonly mode: "settings" | "secrets";
  readonly settings: readonly SettingRow[];
  readonly secrets: readonly SecretRow[];
  readonly secretKey: string;
  readonly secretVal: string;
  readonly onUpdateSetting: (key: string, rawJson: string) => void;
  readonly onSecretKeyChange: (value: string) => void;
  readonly onSecretValChange: (value: string) => void;
  readonly onUpsertSecret: (e: FormEvent) => void;
}

export function SettingsSecretsTab({
  mode,
  settings,
  secrets,
  secretKey,
  secretVal,
  onUpdateSetting,
  onSecretKeyChange,
  onSecretValChange,
  onUpsertSecret,
}: SettingsSecretsTabProps): ReactElement {
  if (mode === "settings") {
    return (
      <div className="panel">
        <div className="panel-body">
          {settings.map((s) => {
            const visibleLabel = `Edit (${s.value_json})`;
            return (
              <div key={s.key} className="list-row">
                <div>
                  <code>{s.key}</code>
                  <div className="starter-meta">{s.description ?? ""}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label={`${visibleLabel} for ${s.key}`}
                  onClick={() => {
                    const nextVal = window.prompt(`JSON value for ${s.key}`, s.value_json);
                    if (nextVal !== null) onUpdateSetting(s.key, nextVal);
                  }}
                >
                  {visibleLabel}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="panel">
      <form className="panel-body" onSubmit={onUpsertSecret}>
        <div className="compose-row">
          <FormField label="Secret key">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                placeholder="Secret key"
                value={secretKey}
                onChange={(e) => onSecretKeyChange(e.target.value)}
              />
            )}
          </FormField>
          <FormField label="Secret value">
            {({ id }) => (
              <input
                id={id}
                type="password"
                className="text-input"
                placeholder="Secret value (write-only)"
                value={secretVal}
                onChange={(e) => onSecretValChange(e.target.value)}
              />
            )}
          </FormField>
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
