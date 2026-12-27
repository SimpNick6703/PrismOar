import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { handleEscapeKey, useListRemovalFocus } from "../../focus-management.js";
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

/**
 * Pure helper computing the next `confirmingKey` state when requesting removal,
 * cancelling, switching rows, or syncing with admin list updates.
 */
export function resolveAdminConfirmingKey(
  currentKey: string | null,
  action:
    | { readonly type: "request"; readonly entryKey: string; readonly isLastAdmin: boolean }
    | { readonly type: "cancel" }
    | {
        readonly type: "sync";
        readonly adminKeys: readonly string[];
        readonly removingKey: string | null;
      },
): string | null {
  if (action.type === "cancel") {
    return null;
  }
  if (action.type === "request") {
    return action.isLastAdmin ? null : action.entryKey;
  }
  if (
    currentKey === null ||
    action.adminKeys.length <= 1 ||
    action.removingKey === currentKey ||
    !action.adminKeys.includes(currentKey)
  ) {
    return null;
  }
  return currentKey;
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
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const providerUserIdInputRef = useRef<HTMLInputElement | null>(null);
  const removeButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const isLastAdmin = admins.length <= 1;
  const providerOptions = buildProviderOptions(configuredProviders, provider);
  const adminKeys = useMemo(
    () => admins.map((a) => `${a.provider}:${a.provider_user_id}`),
    [admins],
  );

  useEffect(() => {
    setConfirmingKey((prev) =>
      resolveAdminConfirmingKey(prev, { type: "sync", adminKeys, removingKey }),
    );
  }, [adminKeys, removingKey]);

  useEffect(() => {
    if (confirmingKey !== null) {
      cancelButtonRef.current?.focus();
    }
  }, [confirmingKey]);

  const focusRemoveButtonByKey = useCallback((entryKey: string): void => {
    removeButtonRefs.current.get(entryKey)?.focus();
  }, []);

  const focusProviderUserIdInput = useCallback((): void => {
    providerUserIdInputRef.current?.focus();
  }, []);

  const { recordRemoval } = useListRemovalFocus({
    itemKeys: adminKeys,
    minFocusableCount: 2,
    focusItemByKey: focusRemoveButtonByKey,
    focusFallback: focusProviderUserIdInput,
  });

  function cancelConfirmation(entryKey: string): void {
    setConfirmingKey(null);
    queueMicrotask(() => {
      removeButtonRefs.current.get(entryKey)?.focus();
    });
  }

  function handleConfirmKeyDown(entryKey: string, event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      handleEscapeKey(event.key, () => setConfirmingKey(null), () => {
        queueMicrotask(() => {
          removeButtonRefs.current.get(entryKey)?.focus();
        });
      });
    }
  }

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
                ref={providerUserIdInputRef}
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
        {admins.map((a, index) => {
          const entryKey = `${a.provider}:${a.provider_user_id}`;
          const isRemoving = removingKey === entryKey;
          const isConfirming = !isLastAdmin && confirmingKey === entryKey;
          const disabled = isLastAdmin || isRemoving;
          const ariaLabel = isLastAdmin
            ? `Remove ${entryKey} (cannot remove the last remaining admin)`
            : `Remove ${entryKey}`;
          return (
            <div key={entryKey} className="list-row">
              <span>
                <code>{a.provider}</code> · {a.provider_user_id}
              </span>
              <span
                className="list-row-actions"
                onKeyDown={
                  isConfirming ? (event) => handleConfirmKeyDown(entryKey, event) : undefined
                }
              >
                {a.note !== null && a.note.length > 0 && (
                  <span className="starter-meta">{a.note}</span>
                )}
                {isConfirming ? (
                  <span
                    className="list-row-actions"
                    role="group"
                    aria-label={`Confirm removal of admin ${entryKey}`}
                  >
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={isRemoving}
                      aria-label={`Confirm remove ${entryKey}`}
                      onClick={() => {
                        recordRemoval(entryKey, index);
                        setConfirmingKey(null);
                        onRemoveAdmin(a.provider, a.provider_user_id);
                      }}
                    >
                      {isRemoving ? "Removing..." : "Confirm Remove"}
                    </button>
                    <button
                      ref={cancelButtonRef}
                      type="button"
                      className="btn btn-sm"
                      disabled={isRemoving}
                      aria-label={`Cancel removing ${entryKey}`}
                      onClick={() => cancelConfirmation(entryKey)}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    ref={(el) => {
                      if (el !== null) {
                        removeButtonRefs.current.set(entryKey, el);
                      } else {
                        removeButtonRefs.current.delete(entryKey);
                      }
                    }}
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={disabled}
                    aria-label={ariaLabel}
                    title={
                      isLastAdmin
                        ? "At least one admin must remain in the allowlist."
                        : `Remove admin ${entryKey}`
                    }
                    onClick={() =>
                      setConfirmingKey((prev) =>
                        resolveAdminConfirmingKey(prev, {
                          type: "request",
                          entryKey,
                          isLastAdmin,
                        }),
                      )
                    }
                  >
                    {isRemoving ? "Removing..." : "Remove"}
                  </button>
                )}
              </span>
            </div>
          );
        })}
      </form>
    </div>
  );
}
