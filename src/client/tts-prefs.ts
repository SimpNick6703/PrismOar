export type TtsModelId = "bulbul:v4-flash" | "bulbul:v3";
export type TtsReadingMode = "summary" | "headings" | "full";

export interface TtsPreferences {
  readonly model: TtsModelId;
  readonly voice: string;
  readonly language: string;
  readonly mode: TtsReadingMode;
  readonly pace: number;
}

export const TTS_PREFS_STORAGE_KEY = "prismoar.ttsPrefs";

export const DEFAULT_TTS_PREFERENCES: TtsPreferences = {
  model: "bulbul:v4-flash",
  voice: "",
  language: "",
  mode: "summary",
  pace: 1.0,
};

export interface TtsVoicePreset {
  readonly id: string;
  readonly label: string;
}

export const BULBUL_V4_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  { id: "", label: "Default (shubh_enhi_ads)" },
  { id: "shubh_enhi_ads", label: "Shubh — English/Hindi Ads" },
  { id: "simran_en_customer", label: "Simran — English Customer Care" },
  { id: "ishita_hi_devotional", label: "Ishita — Hindi Devotional" },
];

export const BULBUL_V3_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  { id: "", label: "Default (shubh)" },
  { id: "shubh", label: "Shubh (default)" },
  { id: "priya", label: "Priya" },
  { id: "ritu", label: "Ritu" },
  { id: "neha", label: "Neha" },
  { id: "pooja", label: "Pooja" },
  { id: "simran", label: "Simran" },
  { id: "kavya", label: "Kavya" },
  { id: "ishita", label: "Ishita" },
  { id: "shreya", label: "Shreya" },
  { id: "roopa", label: "Roopa" },
  { id: "tanya", label: "Tanya" },
  { id: "shruti", label: "Shruti" },
  { id: "suhani", label: "Suhani" },
  { id: "kavitha", label: "Kavitha" },
  { id: "rupali", label: "Rupali" },
  { id: "aditya", label: "Aditya" },
  { id: "rahul", label: "Rahul" },
  { id: "rohan", label: "Rohan" },
  { id: "amit", label: "Amit" },
  { id: "dev", label: "Dev" },
  { id: "ratan", label: "Ratan" },
  { id: "varun", label: "Varun" },
  { id: "manan", label: "Manan" },
  { id: "sumit", label: "Sumit" },
  { id: "kabir", label: "Kabir" },
  { id: "aayan", label: "Aayan" },
  { id: "ashutosh", label: "Ashutosh" },
  { id: "advait", label: "Advait" },
  { id: "anand", label: "Anand" },
  { id: "tarun", label: "Tarun" },
  { id: "sunny", label: "Sunny" },
  { id: "mani", label: "Mani" },
  { id: "gokul", label: "Gokul" },
  { id: "vijay", label: "Vijay" },
  { id: "mohit", label: "Mohit" },
  { id: "rehan", label: "Rehan" },
  { id: "soham", label: "Soham" },
];

export function voicePresetsForModel(model: TtsModelId): readonly TtsVoicePreset[] {
  return model === "bulbul:v3" ? BULBUL_V3_VOICE_PRESETS : BULBUL_V4_VOICE_PRESETS;
}

/**
 * Loads non-sensitive Bulbul TTS preferences from localStorage with safe defaults.
 */
export function getTtsPreferences(): TtsPreferences {
  try {
    const raw = window.localStorage.getItem(TTS_PREFS_STORAGE_KEY);
    if (raw === null || raw.trim().length === 0) {
      return DEFAULT_TTS_PREFERENCES;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_TTS_PREFERENCES;
    }
    const rec = parsed as Record<string, unknown>;
    const model: TtsModelId = rec["model"] === "bulbul:v3" ? "bulbul:v3" : "bulbul:v4-flash";
    const voice = typeof rec["voice"] === "string" ? rec["voice"].trim().slice(0, 64) : "";
    const language = typeof rec["language"] === "string" ? rec["language"].trim().slice(0, 16) : "";
    const rawMode = rec["mode"];
    const mode: TtsReadingMode =
      rawMode === "headings" || rawMode === "full" ? rawMode : "summary";
    const rawPace = rec["pace"];
    const pace =
      typeof rawPace === "number" && Number.isFinite(rawPace)
        ? Math.max(0.5, Math.min(2.0, Number(rawPace.toFixed(2))))
        : 1.0;
    return { model, voice, language, mode, pace };
  } catch {
    return DEFAULT_TTS_PREFERENCES;
  }
}

/**
 * Persists non-sensitive Bulbul TTS preferences to localStorage.
 */
export function setTtsPreferences(prefs: TtsPreferences): void {
  try {
    window.localStorage.setItem(TTS_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}
