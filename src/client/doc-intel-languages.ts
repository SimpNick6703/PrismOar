/**
 * Client-only Document Intelligence and Bulbul TTS language catalog metadata
 * (display labels and native scripts). Kept out of src/shared/doc-intel.ts so
 * the Cloudflare Worker bundle only carries compact BCP-47 code validators.
 */

export interface DocIntelLanguage {
  readonly code: string;
  readonly label: string;
  readonly nativeLabel: string;
  readonly ttsSupported: boolean;
}

export const DOC_INTEL_LANGUAGES: readonly DocIntelLanguage[] = [
  { code: "en-IN", label: "English (India)", nativeLabel: "English", ttsSupported: true },
  { code: "hi-IN", label: "Hindi", nativeLabel: "हिन्दी", ttsSupported: true },
  { code: "bn-IN", label: "Bengali", nativeLabel: "বাংলা", ttsSupported: true },
  { code: "ta-IN", label: "Tamil", nativeLabel: "தமிழ்", ttsSupported: true },
  { code: "te-IN", label: "Telugu", nativeLabel: "తెలుగు", ttsSupported: true },
  { code: "mr-IN", label: "Marathi", nativeLabel: "मराठी", ttsSupported: true },
  { code: "gu-IN", label: "Gujarati", nativeLabel: "ગુજરાતી", ttsSupported: true },
  { code: "kn-IN", label: "Kannada", nativeLabel: "ಕನ್ನಡ", ttsSupported: true },
  { code: "ml-IN", label: "Malayalam", nativeLabel: "മലയാളം", ttsSupported: true },
  { code: "od-IN", label: "Odia", nativeLabel: "ଓଡ଼ିଆ", ttsSupported: true },
  { code: "pa-IN", label: "Punjabi", nativeLabel: "ਪੰਜਾਬੀ", ttsSupported: true },
  { code: "as-IN", label: "Assamese", nativeLabel: "অসমীয়া", ttsSupported: false },
  { code: "ur-IN", label: "Urdu", nativeLabel: "اردو", ttsSupported: false },
  { code: "ne-IN", label: "Nepali", nativeLabel: "नेपाली", ttsSupported: false },
  { code: "sa-IN", label: "Sanskrit", nativeLabel: "संस्कृतम्", ttsSupported: false },
  { code: "kok-IN", label: "Konkani", nativeLabel: "कोंकणी", ttsSupported: false },
  { code: "mai-IN", label: "Maithili", nativeLabel: "मैथिली", ttsSupported: false },
  { code: "mni-IN", label: "Manipuri", nativeLabel: "মৈতৈলোন্", ttsSupported: false },
  { code: "brx-IN", label: "Bodo", nativeLabel: "बर'", ttsSupported: false },
  { code: "doi-IN", label: "Dogri", nativeLabel: "डोगरी", ttsSupported: false },
  { code: "ks-IN", label: "Kashmiri", nativeLabel: "کٲشُر", ttsSupported: false },
  { code: "sat-IN", label: "Santali", nativeLabel: "ᱥᱟᱱᱛᱟᱲᱤ", ttsSupported: false },
  { code: "sd-IN", label: "Sindhi", nativeLabel: "سنڌي", ttsSupported: false },
];

export const TTS_LANGUAGES: readonly DocIntelLanguage[] = DOC_INTEL_LANGUAGES.filter(
  (lang) => lang.ttsSupported,
);
