import type { ModePlugin } from "./types.js";

export const diagnoseMode: ModePlugin = {
  id: "diagnose",
  label: "Diagnose",
  promptSlug: "mode.diagnose",
  metaphor: "circuit_trace",
  description: "Isolate root causes with calibrated hypothesis branching.",
};
