import { apiFetch, isAbortError } from "../../api.js";
import {
  parseAdminAllowRows,
  parseAuditRows,
  parseOtlpRows,
  parsePromptDetail,
  parsePromptRows,
  parseSecretRows,
  parseSettingRows,
  type AdminAllowRow,
  type AdminTab,
  type AuditRow,
  type OtlpRow,
  type PromptRow,
  type PromptVersionRow,
  type SecretRow,
  type SettingRow,
} from "./types.js";

export type LoadableAdminTab = Exclude<AdminTab, "debug">;

export interface LoadTabOptions {
  readonly force?: boolean | undefined;
}

const TAB_LABELS: Readonly<Record<LoadableAdminTab, string>> = {
  prompts: "prompts",
  settings: "settings",
  secrets: "secrets",
  otlp: "OTLP destinations",
  audit: "audit logs",
  admins: "admins",
};

interface PromptDetailOutcome {
  readonly ok: boolean;
  readonly errorMessage: string | null;
}

export interface AdminTabLoaderDeps {
  readonly fetchApi: typeof apiFetch;
  readonly isMounted: () => boolean;
  readonly getSelectedSlug: () => string;
  readonly setStatus: (next: string | null) => void;
  readonly setPrompts: (next: readonly PromptRow[]) => void;
  readonly setSelectedSlug: (next: string) => void;
  readonly setVersions: (next: readonly PromptVersionRow[]) => void;
  readonly setDraftMd: (next: string) => void;
  readonly setSettings: (next: readonly SettingRow[]) => void;
  readonly setSecrets: (next: readonly SecretRow[]) => void;
  readonly setOtlp: (next: readonly OtlpRow[]) => void;
  readonly setAuditLogs: (next: readonly AuditRow[]) => void;
  readonly setAdmins: (next: readonly AdminAllowRow[]) => void;
}

export interface AdminTabLoader {
  readonly loadTab: (next: AdminTab, options?: LoadTabOptions) => Promise<void>;
  readonly loadPromptDetail: (slug: string) => Promise<void>;
  readonly markDirty: (tab: LoadableAdminTab) => void;
  readonly abortAll: () => void;
}

/**
 * Manages AdminConsole tab caching, dirty tracking, AbortControllers,
 * monotonic sequence guards, and parallel prompt list/detail fetches.
 */
export function createAdminTabLoader(deps: AdminTabLoaderDeps): AdminTabLoader {
  const loadedTabs = new Set<LoadableAdminTab>();
  const dirtyTabs = new Set<LoadableAdminTab>();
  const dirtyEpochs = new Map<LoadableAdminTab, number>();
  const tabSeqs = new Map<LoadableAdminTab, number>();
  const tabControllers = new Map<LoadableAdminTab, AbortController>();
  let promptDetailSeq = 0;
  let promptDetailController: AbortController | null = null;

  function shouldFetch(tab: LoadableAdminTab, force?: boolean): boolean {
    if (force === true) {
      return true;
    }
    return !loadedTabs.has(tab) || dirtyTabs.has(tab);
  }

  function markDirty(tab: LoadableAdminTab): void {
    dirtyTabs.add(tab);
    dirtyEpochs.set(tab, (dirtyEpochs.get(tab) ?? 0) + 1);
  }

  function abortAll(): void {
    promptDetailController?.abort();
    promptDetailController = null;
    for (const controller of tabControllers.values()) {
      controller.abort();
    }
    tabControllers.clear();
  }

  async function loadPromptDetailInternal(
    slug: string,
    suppressErrorStatus: boolean,
  ): Promise<PromptDetailOutcome> {
    if (!deps.isMounted()) return { ok: false, errorMessage: null };
    promptDetailController?.abort();
    const controller = new AbortController();
    promptDetailController = controller;
    const token = ++promptDetailSeq;
    deps.setSelectedSlug(slug);

    const isCurrent = (): boolean => deps.isMounted() && token === promptDetailSeq;

    try {
      const res = await deps.fetchApi(
        `/api/admin/prompts/${encodeURIComponent(slug)}`,
        parsePromptDetail,
        { signal: controller.signal },
      );
      if (!isCurrent()) return { ok: false, errorMessage: null };
      if (res.ok && res.envelope?.data) {
        deps.setVersions(res.envelope.data.versions);
        deps.setDraftMd(res.envelope.data.versions[0]?.content_md ?? "");
        return { ok: true, errorMessage: null };
      }
      const errorMessage = res.envelope?.message ?? `Failed to load prompt (${res.status}).`;
      if (!suppressErrorStatus) {
        deps.setStatus(errorMessage);
      }
      return { ok: false, errorMessage };
    } catch (err: unknown) {
      if (isAbortError(err, controller.signal) || !isCurrent()) {
        return { ok: false, errorMessage: null };
      }
      const errorMessage = "Network error while loading prompt.";
      if (!suppressErrorStatus) {
        deps.setStatus(errorMessage);
      }
      return { ok: false, errorMessage };
    } finally {
      if (promptDetailController === controller) {
        promptDetailController = null;
      }
    }
  }

  async function loadPromptDetail(slug: string): Promise<void> {
    await loadPromptDetailInternal(slug, false);
  }

  async function loadTab(next: AdminTab, options?: LoadTabOptions): Promise<void> {
    if (!deps.isMounted() || next === "debug") return;
    const tab: LoadableAdminTab = next;
    if (!shouldFetch(tab, options?.force)) return;

    tabControllers.get(tab)?.abort();
    const controller = new AbortController();
    tabControllers.set(tab, controller);
    const token = (tabSeqs.get(tab) ?? 0) + 1;
    tabSeqs.set(tab, token);
    const startDirtyEpoch = dirtyEpochs.get(tab) ?? 0;

    const isLatestToken = (): boolean => tabSeqs.get(tab) === token;
    const isCurrent = (): boolean => deps.isMounted() && isLatestToken();
    const label = TAB_LABELS[tab];
    const init: RequestInit = { signal: controller.signal };

    function markSucceeded(): void {
      if (!isCurrent()) return;
      loadedTabs.add(tab);
      if ((dirtyEpochs.get(tab) ?? 0) === startDirtyEpoch) {
        dirtyTabs.delete(tab);
      }
    }

    function markFailedOrAborted(): void {
      if (!isLatestToken()) return;
      dirtyTabs.add(tab);
    }

    async function fetchAndApply<TData>(
      path: string,
      parser: (value: unknown) => TData | null,
      apply: (data: TData) => void,
    ): Promise<boolean> {
      const res = await deps.fetchApi(path, parser, init);
      if (!isCurrent()) return false;
      if (res.ok && res.envelope?.data) {
        apply(res.envelope.data);
        return true;
      }
      deps.setStatus(res.envelope?.message ?? `Failed to load ${label} (${res.status}).`);
      return false;
    }

    async function loadPromptsTab(): Promise<boolean> {
      const initialSlug = deps.getSelectedSlug();
      if (initialSlug.length > 0) {
        const [listRes, detailOutcome] = await Promise.all([
          deps.fetchApi("/api/admin/prompts", parsePromptRows, init),
          loadPromptDetailInternal(initialSlug, true),
        ]);
        if (!isCurrent()) return false;
        if (!listRes.ok || !listRes.envelope?.data) {
          deps.setStatus(
            listRes.envelope?.message ?? `Failed to load ${label} (${listRes.status}).`,
          );
          return false;
        }
        const rows = listRes.envelope.data;
        deps.setPrompts(rows);
        const activeSlug = deps.getSelectedSlug();
        const hasActiveSlug = activeSlug.length > 0 && rows.some((row) => row.slug === activeSlug);
        if (hasActiveSlug) {
          if (activeSlug === initialSlug && !detailOutcome.ok) {
            if (detailOutcome.errorMessage !== null) {
              deps.setStatus(detailOutcome.errorMessage);
            }
            return false;
          }
          return true;
        }
        const fallbackSlug = rows[0]?.slug ?? "";
        if (fallbackSlug.length > 0) {
          const fallbackOutcome = await loadPromptDetailInternal(fallbackSlug, false);
          return isCurrent() && fallbackOutcome.ok;
        }
        deps.setSelectedSlug("");
        deps.setVersions([]);
        deps.setDraftMd("");
        return true;
      }

      const listRes = await deps.fetchApi("/api/admin/prompts", parsePromptRows, init);
      if (!isCurrent()) return false;
      if (!listRes.ok || !listRes.envelope?.data) {
        deps.setStatus(
          listRes.envelope?.message ?? `Failed to load ${label} (${listRes.status}).`,
        );
        return false;
      }
      const rows = listRes.envelope.data;
      deps.setPrompts(rows);
      const firstSlug = rows[0]?.slug ?? "";
      if (firstSlug.length > 0) {
        const detailOutcome = await loadPromptDetailInternal(firstSlug, false);
        return isCurrent() && detailOutcome.ok;
      }
      deps.setSelectedSlug("");
      deps.setVersions([]);
      deps.setDraftMd("");
      return true;
    }

    try {
      let ok = false;
      if (next === "prompts") {
        ok = await loadPromptsTab();
      } else if (next === "settings") {
        ok = await fetchAndApply("/api/admin/settings", parseSettingRows, deps.setSettings);
      } else if (next === "secrets") {
        ok = await fetchAndApply("/api/admin/secrets", parseSecretRows, deps.setSecrets);
      } else if (next === "otlp") {
        ok = await fetchAndApply(
          "/api/admin/observability/destinations",
          parseOtlpRows,
          deps.setOtlp,
        );
      } else if (next === "audit") {
        ok = await fetchAndApply("/api/admin/audit-logs", parseAuditRows, deps.setAuditLogs);
      } else if (next === "admins") {
        ok = await fetchAndApply("/api/admin/admins", parseAdminAllowRows, deps.setAdmins);
      }

      if (!isCurrent()) return;
      if (ok) {
        markSucceeded();
      } else {
        markFailedOrAborted();
      }
    } catch (err: unknown) {
      markFailedOrAborted();
      if (isAbortError(err, controller.signal) || !isCurrent()) return;
      deps.setStatus(`Network error while loading ${label}.`);
    } finally {
      if (tabControllers.get(next) === controller) {
        tabControllers.delete(next);
      }
    }
  }

  return {
    loadTab,
    loadPromptDetail,
    markDirty,
    abortAll,
  };
}
