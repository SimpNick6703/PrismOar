import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import type { AuthProviderInfo } from "./AuthPopover.js";
import { useAccessibleTabs } from "./useAccessibleTabs.js";
import { AdminsTab } from "./admin/AdminsTab.js";
import { AuditDebugTab } from "./admin/AuditDebugTab.js";
import { ObservabilityTab } from "./admin/ObservabilityTab.js";
import { PromptsTab } from "./admin/PromptsTab.js";
import { SettingsSecretsTab } from "./admin/SettingsSecretsTab.js";
import { createAdminActions } from "./admin/admin-actions.js";
import type {
  AdminAllowRow,
  AdminTab,
  AuditRow,
  OtlpRow,
  PromptRow,
  PromptVersionRow,
  SecretRow,
  SettingRow,
} from "./admin/types.js";

export interface AdminConsoleProps {
  readonly providers?: readonly AuthProviderInfo[];
  readonly onOpenDiffViewer?: () => void;
}

const ADMIN_TABS: readonly (readonly [AdminTab, string])[] = [
  ["prompts", "Prompts"],
  ["settings", "Settings"],
  ["secrets", "Secrets"],
  ["otlp", "OTLP"],
  ["audit", "Audit Logs"],
  ["debug", "Debug"],
  ["admins", "Admins"],
] as const;

/**
 * Admin Console wired to server-protected /api/admin/* endpoints.
 * Automatically receives 403 when previewing in "View As User" mode.
 */
export function AdminConsole({
  providers = [],
  onOpenDiffViewer,
}: AdminConsoleProps = {}): ReactElement {
  const [tab, setTab] = useState<AdminTab>("prompts");
  const [status, setStatus] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<readonly PromptRow[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string>("");
  const selectedSlugRef = useRef<string>(selectedSlug);
  const [versions, setVersions] = useState<readonly PromptVersionRow[]>([]);
  const [draftMd, setDraftMd] = useState<string>("");
  const [changeSummary, setChangeSummary] = useState<string>("");
  const [settings, setSettings] = useState<readonly SettingRow[]>([]);
  const [secrets, setSecrets] = useState<readonly SecretRow[]>([]);
  const [secretKey, setSecretKey] = useState("");
  const [secretVal, setSecretVal] = useState("");
  const [otlp, setOtlp] = useState<readonly OtlpRow[]>([]);
  const [otlpName, setOtlpName] = useState("");
  const [otlpUrl, setOtlpUrl] = useState("");
  const [otlpAuth, setOtlpAuth] = useState("");
  const [auditLogs, setAuditLogs] = useState<readonly AuditRow[]>([]);
  const [debugId, setDebugId] = useState("");
  const [debugJson, setDebugJson] = useState<string | null>(null);
  const [admins, setAdmins] = useState<readonly AdminAllowRow[]>([]);
  const [newAdminProv, setNewAdminProv] = useState<string>(
    () => providers[0]?.id ?? "discord",
  );
  const [newAdminId, setNewAdminId] = useState("");
  const [removingAdminKey, setRemovingAdminKey] = useState<string | null>(null);

  useEffect(() => {
    const first = providers[0];
    if (first !== undefined && !providers.some((p) => p.id === newAdminProv)) {
      setNewAdminProv(first.id);
    }
  }, [providers, newAdminProv]);

  const actions = useMemo(
    () =>
      createAdminActions({
        getSelectedSlug: () => selectedSlugRef.current,
        setStatus,
        setPrompts,
        setSelectedSlug: (next) => {
          selectedSlugRef.current = next;
          setSelectedSlug(next);
        },
        setVersions,
        setDraftMd,
        setChangeSummary,
        setSettings,
        setSecrets,
        setSecretKey,
        setSecretVal,
        setOtlp,
        setOtlpName,
        setOtlpUrl,
        setOtlpAuth,
        setAuditLogs,
        setDebugJson,
        setAdmins,
        setNewAdminId,
        setRemovingAdminKey,
      }),
    [],
  );

  useEffect(() => {
    actions.setMounted(true);
    return () => {
      actions.dispose();
    };
  }, [actions]);

  useEffect(() => {
    void actions.loadTab(tab);
  }, [actions, tab]);

  const activeIndex = Math.max(
    0,
    ADMIN_TABS.findIndex(([id]) => id === tab),
  );

  const handleSelectIndex = useCallback((index: number): void => {
    const target = ADMIN_TABS[index];
    if (target !== undefined) {
      setTab(target[0]);
    }
  }, []);

  const { getTabProps, getTabPanelProps } = useAccessibleTabs({
    count: ADMIN_TABS.length,
    activeIndex,
    onSelectIndex: handleSelectIndex,
  });

  function handlePublishPrompt(e: FormEvent): void {
    e.preventDefault();
    void actions.publishPrompt(selectedSlug, draftMd, changeSummary);
  }

  function handleUpsertSecret(e: FormEvent): void {
    e.preventDefault();
    void actions.upsertSecret(secretKey, secretVal);
  }

  function handleAddOtlp(e: FormEvent): void {
    e.preventDefault();
    void actions.addOtlp(otlpName, otlpUrl, otlpAuth);
  }

  function handleLookupDebug(e: FormEvent): void {
    e.preventDefault();
    void actions.lookupDebug(debugId);
  }

  function handleAddAdmin(e: FormEvent): void {
    e.preventDefault();
    void actions.addAdmin(newAdminProv, newAdminId);
  }

  return (
    <section>
      <div className="section-title">
        <h1>Admin Console</h1>
        <span className="starter-meta" role="status" aria-live="polite">
          {status ?? ""}
        </span>
      </div>

      <div className="hero-actions admin-tab-bar" role="tablist" aria-label="Admin console sections">
        {ADMIN_TABS.map(([id, label], index) => (
          <button
            key={id}
            type="button"
            {...getTabProps(index)}
            className={`btn btn-sm${tab === id ? " btn-primary" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div {...getTabPanelProps()}>
        {tab === "prompts" && (
          <PromptsTab
            prompts={prompts}
            selectedSlug={selectedSlug}
            versions={versions}
            draftMd={draftMd}
            changeSummary={changeSummary}
            onSelectPrompt={(slug) => void actions.loadPromptDetail(slug)}
            onDraftChange={setDraftMd}
            onChangeSummaryChange={setChangeSummary}
            onPublish={handlePublishPrompt}
            {...(onOpenDiffViewer !== undefined ? { onOpenDiffViewer } : {})}
          />
        )}

        {(tab === "settings" || tab === "secrets") && (
          <SettingsSecretsTab
            mode={tab}
            settings={settings}
            secrets={secrets}
            secretKey={secretKey}
            secretVal={secretVal}
            onUpdateSetting={(key, rawJson) => void actions.updateSetting(key, rawJson)}
            onSecretKeyChange={setSecretKey}
            onSecretValChange={setSecretVal}
            onUpsertSecret={handleUpsertSecret}
          />
        )}

        {tab === "otlp" && (
          <ObservabilityTab
            destinations={otlp}
            name={otlpName}
            url={otlpUrl}
            auth={otlpAuth}
            onNameChange={setOtlpName}
            onUrlChange={setOtlpUrl}
            onAuthChange={setOtlpAuth}
            onAdd={handleAddOtlp}
            onTest={(id) => void actions.testOtlp(id)}
          />
        )}

        {(tab === "audit" || tab === "debug") && (
          <AuditDebugTab
            mode={tab}
            auditLogs={auditLogs}
            debugId={debugId}
            debugJson={debugJson}
            onDebugIdChange={setDebugId}
            onLookupDebug={handleLookupDebug}
          />
        )}

        {tab === "admins" && (
          <AdminsTab
            admins={admins}
            provider={newAdminProv}
            providerUserId={newAdminId}
            removingKey={removingAdminKey}
            configuredProviders={providers}
            onProviderChange={setNewAdminProv}
            onProviderUserIdChange={setNewAdminId}
            onAddAdmin={handleAddAdmin}
            onRemoveAdmin={(prov, id) => void actions.removeAdmin(prov, id)}
          />
        )}
      </div>
    </section>
  );
}
