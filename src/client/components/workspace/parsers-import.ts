import { parseRecord, parseString } from "../../../shared/runtime-guards.js";

export type NormalizedImportResult =
  | { readonly ok: true; readonly payloadJson: string }
  | { readonly ok: false; readonly message: string };

const MAX_IMPORT_JSON_CHARS = 512_000;
const MAX_IMPORT_MESSAGES = 200;

/**
 * Validates and normalizes either PrismOar Export JSON (`topic`, `messages[].text`)
 * or API import JSON (`title`, `messages[].contentText`) into the payload expected
 * by `POST /api/threads/import-json`.
 */
export function normalizeThreadImportPayload(rawText: string): NormalizedImportResult {
  if (rawText.trim().length === 0 || rawText.length > MAX_IMPORT_JSON_CHARS) {
    return {
      ok: false,
      message: "Import JSON must be between 1 and 512000 characters.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, message: "Selected file is not valid JSON." };
  }
  const rec = parseRecord(parsed);
  if (rec === null) {
    return { ok: false, message: "Import JSON must contain a top-level object." };
  }
  const rawMessages = rec["messages"];
  if (!Array.isArray(rawMessages)) {
    return { ok: false, message: "Import JSON must include a messages array." };
  }

  const normalizedMessages: Array<{
    readonly role: "user" | "assistant";
    readonly contentText: string;
  }> = [];
  for (const item of rawMessages) {
    const msgRec = parseRecord(item);
    if (msgRec === null) continue;
    const roleRaw = parseString(msgRec["role"]);
    if (roleRaw === "system") continue;
    const role: "user" | "assistant" = roleRaw === "assistant" ? "assistant" : "user";
    const contentText =
      parseString(msgRec["contentText"]) ?? parseString(msgRec["text"]) ?? "";
    if (contentText.trim().length > 0) {
      normalizedMessages.push({
        role,
        contentText: contentText.slice(0, 16_000),
      });
    }
  }

  if (normalizedMessages.length === 0 || normalizedMessages.length > MAX_IMPORT_MESSAGES) {
    return {
      ok: false,
      message: `Import must contain between 1 and ${MAX_IMPORT_MESSAGES} user/assistant messages.`,
    };
  }

  const rawTitle = parseString(rec["title"]) ?? parseString(rec["topic"]) ?? "";
  const rawMode = parseString(rec["mode"]) ?? "guided_chat";
  const payloadJson = JSON.stringify({
    title: rawTitle.trim() || "Imported thread",
    mode: rawMode,
    messages: normalizedMessages,
  });

  if (payloadJson.length > MAX_IMPORT_JSON_CHARS) {
    return {
      ok: false,
      message: "Normalized import payload exceeds 512000 characters.",
    };
  }

  return { ok: true, payloadJson };
}
