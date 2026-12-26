export type AdminTab = "prompts" | "settings" | "secrets" | "otlp" | "audit" | "debug" | "admins";

export interface PromptRow {
  readonly slug: string;
  readonly title: string;
  readonly active_version_id: string | null;
}

export interface PromptVersionRow {
  readonly id: string;
  readonly version_number: number;
  readonly content_md: string;
  readonly status: string;
  readonly created_at: number;
}

export interface SettingRow {
  readonly key: string;
  readonly value_json: string;
  readonly description: string | null;
}

export interface SecretRow {
  readonly key: string;
  readonly last4: string | null;
  readonly protected: boolean;
}

export interface OtlpRow {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly authHeaderName: string;
  readonly hasAuth: boolean;
}

export interface AuditRow {
  readonly id: string;
  readonly actorDisplay: string;
  readonly action: string;
  readonly summary: string;
  readonly requestId: string | null;
  readonly createdAt: number;
}

export interface AdminAllowRow {
  readonly provider: string;
  readonly provider_user_id: string;
  readonly note: string | null;
}
