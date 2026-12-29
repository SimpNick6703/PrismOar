import { type ReactElement } from "react";
import type { DocIntelProviderId } from "../../../shared/doc-intel.js";
import { DocIntelPanel, type DocIntelAttachPayload } from "./DocIntelPanel.js";
import { useDocIntel } from "./useDocIntel.js";

export interface DocIntelLazyPanelProps {
  readonly provider: DocIntelProviderId;
  readonly onInsertIntoChat: (attachment: DocIntelAttachPayload) => void;
  readonly onDismiss: () => void;
}

/**
 * Lazy-loaded Document AI boundary that owns useDocIntel() so the main
 * WorkspaceView chunk excludes Document AI polling logic until opened, and
 * resets active polling whenever the panel is dismissed.
 */
export function DocIntelLazyPanel({
  provider,
  onInsertIntoChat,
  onDismiss,
}: DocIntelLazyPanelProps): ReactElement {
  const docIntel = useDocIntel();

  return (
    <DocIntelPanel
      provider={provider}
      state={docIntel.state}
      onSubmitFile={docIntel.submitFile}
      onInsertIntoChat={onInsertIntoChat}
      onReset={docIntel.reset}
      onDismiss={() => {
        docIntel.reset();
        onDismiss();
      }}
    />
  );
}
