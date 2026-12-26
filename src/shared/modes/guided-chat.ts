import type { ModePlugin } from "./types.js";

export const guidedChatMode: ModePlugin = {
  id: "guided_chat",
  label: "Guided Chat",
  promptSlug: "mode.guided_chat",
  metaphor: "tower_skyline",
  description: "Weigh architectural tradeoffs with live probability towers.",
};
