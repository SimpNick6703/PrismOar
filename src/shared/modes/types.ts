import type { LearningModeId } from "../cartridge-schema.js";

export interface ModePlugin {
  readonly id: LearningModeId;
  readonly label: string;
  readonly promptSlug: string;
  readonly metaphor: string;
  readonly description: string;
}
