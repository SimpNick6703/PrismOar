import type { ModePlugin } from "./types.js";

export const questMode: ModePlugin = {
  id: "quest",
  label: "Quest",
  promptSlug: "mode.quest",
  metaphor: "portal_deck",
  description: "Walk through layered decision scenarios step by step.",
};
