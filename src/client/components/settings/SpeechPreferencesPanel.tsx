import type { ReactElement } from "react";
import { TTS_LANGUAGES } from "../../doc-intel-languages.js";
import {
  voicePresetsForModel,
  type TtsModelId,
  type TtsPreferences,
  type TtsReadingMode,
} from "../../tts-prefs.js";
import { FormField } from "../FormField.js";
import { PanelHeader } from "../PanelHeader.js";

export interface SpeechPreferencesPanelProps {
  readonly ttsPrefs: TtsPreferences;
  readonly onUpdateTtsPrefs: (next: TtsPreferences) => void;
}

/**
 * Local Bulbul TTS speech preferences panel (model, speaker preset, language,
 * reading mode, and speech pace).
 */
export function SpeechPreferencesPanel({
  ttsPrefs,
  onUpdateTtsPrefs,
}: SpeechPreferencesPanelProps): ReactElement {
  return (
    <div className="panel">
      <PanelHeader title="Speech (Bulbul TTS)">
        <span className="tile-tag">{ttsPrefs.model}</span>
      </PanelHeader>
      <div className="panel-body">
        <label className="starter-meta" htmlFor="tts-model-select">
          TTS model
        </label>
        <select
          id="tts-model-select"
          className="text-input"
          value={ttsPrefs.model}
          onChange={(e) => {
            const model: TtsModelId =
              e.target.value === "bulbul:v3" ? "bulbul:v3" : "bulbul:v4-flash";
            onUpdateTtsPrefs({ ...ttsPrefs, model, voice: "" });
          }}
        >
          <option value="bulbul:v4-flash">Bulbul v4 Flash (latest)</option>
          <option value="bulbul:v3">Bulbul v3 (classic speakers)</option>
        </select>

        <label className="starter-meta" htmlFor="tts-voice-select">
          Voice / speaker preset
        </label>
        <select
          id="tts-voice-select"
          className="text-input"
          value={
            voicePresetsForModel(ttsPrefs.model).some((v) => v.id === ttsPrefs.voice)
              ? ttsPrefs.voice
              : ""
          }
          onChange={(e) => onUpdateTtsPrefs({ ...ttsPrefs, voice: e.target.value })}
        >
          {voicePresetsForModel(ttsPrefs.model).map((preset) => (
            <option key={preset.id || "default"} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>

        {ttsPrefs.model === "bulbul:v4-flash" && (
          <FormField id="tts-custom-voice" label="Custom v4-flash persona ID (optional)">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                value={ttsPrefs.voice}
                onChange={(e) => onUpdateTtsPrefs({ ...ttsPrefs, voice: e.target.value.trim() })}
                placeholder="e.g. simran_en_customer"
                maxLength={64}
                autoComplete="off"
              />
            )}
          </FormField>
        )}

        <label className="starter-meta" htmlFor="tts-language-select">
          Default speech language
        </label>
        <select
          id="tts-language-select"
          className="text-input"
          value={ttsPrefs.language}
          onChange={(e) => onUpdateTtsPrefs({ ...ttsPrefs, language: e.target.value })}
        >
          <option value="">Auto (en-IN)</option>
          {TTS_LANGUAGES.map((lang) => (
            <option key={lang.code} value={lang.code}>
              {lang.nativeLabel} — {lang.label} ({lang.code})
            </option>
          ))}
        </select>

        <label className="starter-meta" htmlFor="tts-mode-select">
          Reading mode for long replies
        </label>
        <select
          id="tts-mode-select"
          className="text-input"
          value={ttsPrefs.mode}
          onChange={(e) => {
            const mode: TtsReadingMode =
              e.target.value === "headings" || e.target.value === "full"
                ? e.target.value
                : "summary";
            onUpdateTtsPrefs({ ...ttsPrefs, mode });
          }}
        >
          <option value="summary">Smart summary + headings (recommended)</option>
          <option value="headings">Headings &amp; sections only</option>
          <option value="full">Full cleaned text (up to 2,000 chars)</option>
        </select>

        <label className="starter-meta" htmlFor="tts-pace-range">
          Speech pace: {ttsPrefs.pace.toFixed(2)}x
        </label>
        <input
          id="tts-pace-range"
          type="range"
          min={0.5}
          max={2}
          step={0.05}
          value={ttsPrefs.pace}
          onChange={(e) =>
            onUpdateTtsPrefs({ ...ttsPrefs, pace: Number(e.target.value) || 1.0 })
          }
        />
      </div>
    </div>
  );
}
